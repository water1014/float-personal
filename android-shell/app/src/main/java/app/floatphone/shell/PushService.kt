package app.floatphone.shell

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.util.UUID
import kotlin.concurrent.thread

/**
 * 推送前台服务：不依赖 Google 服务的自建长连接。
 *
 * 原理：用 WebView 里已登录的站点 Cookie 调用站点接口拿到
 * Supabase 地址 / anon key / 当前用户 id，然后用 OkHttp WebSocket
 * 直连 Supabase Realtime，订阅个人频道 shellpush:<userId>。
 * 服务端（push-generate / 测试按钮）发离线消息时会向该频道广播一份，
 * 本服务收到即弹系统通知——App 被杀也能收（前台服务存活期间）。
 */
class PushService : Service() {

    companion object {
        private const val CH_KEEPALIVE = "shell_keepalive"
        private const val CH_MESSAGES = "shell_messages"
        private const val CH_CALLS = "shell_calls"
        private const val NOTIF_FG_ID = 1
        private var running = false

        fun start(context: Context) {
            if (running) return
            val intent = Intent(context, PushService::class.java)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent)
            else context.startService(intent)
        }
    }

    private val client = OkHttpClient.Builder()
        .pingInterval(25, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private var socket: WebSocket? = null
    private var stopped = false
    private var msgSeq = 2
    private var notifId = 100
    private var shellSubRegistered = false
    @Volatile private var lastConfigError = "推送配置尚未获取"
    // Keep a short in-memory conversation preview so repeated messages from one
    // character update a single heads-up thread instead of flooding the shade.
    private val messageHistory = LinkedHashMap<String, MutableList<Pair<String, Long>>>()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
        createChannels()
        startForeground(NOTIF_FG_ID, buildKeepAliveNotification("等待连接…"))
        thread(name = "shell-push-loop") { connectionLoop() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    override fun onDestroy() {
        stopped = true
        running = false
        socket?.cancel()
        super.onDestroy()
    }

    // ── 连接循环：拿配置 → 连 WS → 断线退避重连 ──
    private fun connectionLoop() {
        var backoffSec = 5L
        while (!stopped) {
            val config = fetchConfig()
            if (config == null) {
                updateKeepAlive("$lastConfigError，稍后重试")
                sleepSec(60); continue
            }
            updateKeepAlive("已连接，等待角色消息")
            val closedNormally = runSocket(config)
            if (stopped) break
            updateKeepAlive("连接断开，重连中…")
            sleepSec(if (closedNormally) 3 else backoffSec)
            backoffSec = (backoffSec * 2).coerceAtMost(120)
            if (closedNormally) backoffSec = 5
        }
    }

    private data class PushConfig(val supabaseUrl: String, val anonKey: String, val userId: String)

    private data class DeviceCredentials(val id: String, val token: String)

    /**
     * Per-install identity. The random bearer token is encrypted with an AES key
     * held by Android Keystore; only the non-secret UUID is stored in preferences.
     */
    private fun deviceCredentials(): DeviceCredentials {
        val prefs = getSharedPreferences("float_shell_push", MODE_PRIVATE)
        val alias = "float_shell_push_device_v1"
        var deviceId = prefs.getString("device_id", null) ?: UUID.randomUUID().toString()
        fun key(): SecretKey {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            val existing = store.getKey(alias, null) as? SecretKey
            if (existing != null) return existing
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            generator.init(
                KeyGenParameterSpec.Builder(
                    alias,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setRandomizedEncryptionRequired(true)
                    .build(),
            )
            return generator.generateKey()
        }
        fun decrypt(blob: String): String? = runCatching {
            val parts = blob.split(":")
            require(parts.size == 2)
            val iv = Base64.decode(parts[0], Base64.NO_WRAP)
            val encrypted = Base64.decode(parts[1], Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
            String(cipher.doFinal(encrypted), Charsets.UTF_8)
        }.getOrNull()

        val savedBlob = prefs.getString("token_blob", null)
        val existingToken = savedBlob?.let(::decrypt)
        if (!existingToken.isNullOrBlank()) {
            prefs.edit().putString("device_id", deviceId).apply()
            return DeviceCredentials(deviceId, existingToken)
        }
        // If Android Keystore data was invalidated (for example after restoring app
        // preferences onto a different device), rotate the UUID rather than trying
        // to overwrite credentials belonging to the previous installation.
        if (!savedBlob.isNullOrBlank()) deviceId = UUID.randomUUID().toString()

        val random = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val token = Base64.encodeToString(random, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val encrypted = cipher.doFinal(token.toByteArray(Charsets.UTF_8))
        val blob = Base64.encodeToString(cipher.iv, Base64.NO_WRAP) + ":" +
            Base64.encodeToString(encrypted, Base64.NO_WRAP)
        prefs.edit().putString("device_id", deviceId).putString("token_blob", blob).apply()
        return DeviceCredentials(deviceId, token)
    }

    /** Register this installation, then fetch only the public Realtime connection settings. */
    private fun fetchConfig(): PushConfig? {
        var stage = "初始化推送连接"
        return try {
            val baseUrl = BuildConfig.PUSH_SERVER_URL.trimEnd('/')
            if (!baseUrl.startsWith("https://")) {
                lastConfigError = "推送服务器地址无效"
                return null
            }
            stage = "生成设备凭证"
            val credentials = deviceCredentials()
            val registrationBody = JSONObject()
                .put("deviceId", credentials.id)
                .put("token", credentials.token)
                .toString()
                .toRequestBody("application/json".toMediaType())
            val registration = Request.Builder()
                .url("$baseUrl/api/push/shell/register")
                .post(registrationBody)
                .build()
            stage = "注册设备"
            client.newCall(registration).execute().use { response ->
                if (!response.isSuccessful) {
                    val detail = runCatching {
                        JSONObject(response.body?.string().orEmpty()).optString("error")
                    }.getOrDefault("")
                    lastConfigError = "设备注册失败 HTTP ${response.code}" +
                        if (detail.isNotBlank()) "（$detail）" else ""
                    return null
                }
            }

            val configRequest = Request.Builder()
                .url("$baseUrl/api/push/shell/register?deviceId=${credentials.id}")
                .header("Authorization", "Bearer ${credentials.token}")
                .header("Accept", "application/json")
                .get()
                .build()
            stage = "获取推送配置"
            val config = client.newCall(configRequest).execute().use { response ->
                if (!response.isSuccessful) {
                    val detail = runCatching {
                        JSONObject(response.body?.string().orEmpty()).optString("error")
                    }.getOrDefault("")
                    lastConfigError = "获取配置失败 HTTP ${response.code}" +
                        if (detail.isNotBlank()) "（$detail）" else ""
                    return null
                }
                JSONObject(response.body?.string() ?: run {
                    lastConfigError = "服务器返回了空配置"
                    return null
                })
            }
            if (!config.optBoolean("configured")) {
                lastConfigError = "服务器尚未配置 Realtime"
                return null
            }
            val url = config.optString("supabaseUrl")
            val key = config.optString("anonKey")
            if (url.isBlank() || key.isBlank()) {
                lastConfigError = "服务器未返回 Supabase 连接参数"
                return null
            }
            shellSubRegistered = true
            lastConfigError = "推送服务器已连接"
            PushConfig(url.trimEnd('/'), key, "shell-device:${credentials.id}")
        } catch (error: Exception) {
            lastConfigError = when (stage) {
                "生成设备凭证" -> "设备凭证初始化失败（${error.javaClass.simpleName}）"
                "注册设备" -> "设备注册请求失败（${error.javaClass.simpleName}）"
                "获取推送配置" -> "获取推送配置请求失败（${error.javaClass.simpleName}）"
                else -> "推送连接失败（${error.javaClass.simpleName}）"
            }
            null
        }
    }

    /** 跑一条 WebSocket 直到断开；返回是否属于正常关闭。 */
    private fun runSocket(config: PushConfig): Boolean {
        val wsUrl = config.supabaseUrl.replaceFirst("http", "ws") +
            "/realtime/v1/websocket?apikey=${config.anonKey}&vsn=1.0.0"
        val topic = "realtime:shellpush:${config.userId}"
        val lock = Object()
        var normal = false
        var done = false

        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val join = JSONObject()
                    .put("topic", topic)
                    .put("event", "phx_join")
                    .put("ref", "1")
                    .put(
                        "payload",
                        JSONObject().put(
                            "config",
                            JSONObject()
                                .put("broadcast", JSONObject().put("self", false))
                                .put("presence", JSONObject().put("key", "")),
                        ),
                    )
                webSocket.send(join.toString())
                // Phoenix 心跳（OkHttp pingInterval 是 TCP 层，这里是协议层）
                thread(name = "shell-push-heartbeat") {
                    while (!done && !stopped) {
                        sleepSec(25)
                        if (done || stopped) break
                        runCatching {
                            webSocket.send(
                                JSONObject()
                                    .put("topic", "phoenix")
                                    .put("event", "heartbeat")
                                    .put("payload", JSONObject())
                                    .put("ref", (msgSeq++).toString())
                                    .toString(),
                            )
                        }
                    }
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                runCatching {
                    val msg = JSONObject(text)
                    if (msg.optString("event") != "broadcast") return
                    val payload = msg.optJSONObject("payload") ?: return
                    if (payload.optString("event") != "notify") return
                    val body = payload.optJSONObject("payload") ?: return
                    val title = body.optString("title").ifEmpty { "小手机" }
                    val text2 = body.optString("body").ifEmpty { "有新消息" }
                    // 来电：全屏来电通知（任何一步失败回落普通通知，主路不受影响）
                    if (body.optString("kind") == "call") {
                        val shown = runCatching {
                            showIncomingCallNotification(
                                body.optString("characterName").ifEmpty { title },
                                body.optString("sessionId"),
                                body.optLong("callTs", System.currentTimeMillis()),
                            )
                        }.isSuccess
                        if (shown) return
                    }
                    showMessageNotification(title, text2, body.optString("url").ifBlank { "/" })
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                normal = true
                synchronized(lock) { done = true; lock.notifyAll() }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                synchronized(lock) { done = true; lock.notifyAll() }
            }
        }

        socket = client.newWebSocket(
            Request.Builder().url(wsUrl).build(),
            listener,
        )
        synchronized(lock) {
            while (!done && !stopped) runCatching { lock.wait(30_000) }
        }
        socket?.cancel()
        socket = null
        return normal
    }

    // ── 通知 ──
    private fun createChannels() {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CH_KEEPALIVE, "后台连接", NotificationManager.IMPORTANCE_MIN).apply {
                description = "维持角色消息接收通道（可在此关闭常驻通知的显示）"
                setShowBadge(false)
            },
        )
        manager.createNotificationChannel(
            NotificationChannel(CH_MESSAGES, "角色消息", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "角色发来的离线消息"
            },
        )
        manager.createNotificationChannel(
            NotificationChannel(CH_CALLS, "角色来电", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "角色打来的语音电话（只振动，不响铃）"
                setSound(null, null)
                enableVibration(false) // 振动由 CallAlert 循环控制，渠道自带的一次性振动关掉
            },
        )
    }

    private fun contentIntent(targetUrl: String? = null, requestCode: Int = 0): PendingIntent {
        val intent = Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        if (!targetUrl.isNullOrBlank()) {
            val destination = if (targetUrl.startsWith("/")) {
                if (BuildConfig.LOCAL_UI) {
                    // The APK contains a single exported page. Preserve query/hash
                    // state, but never try to load a hosted route from appassets.
                    MainActivity.LOCAL_START_URL +
                        targetUrl.substringAfter("?", "").takeIf { targetUrl.contains("?") }?.let { "?$it" }.orEmpty() +
                        targetUrl.substringAfter("#", "").takeIf { targetUrl.contains("#") }?.let { "#$it" }.orEmpty()
                } else {
                    MainActivity.SITE_URL.trimEnd('/') + targetUrl
                }
            } else {
                ""
            }
            if (destination.isNotBlank()) {
                intent.putExtra(MainActivity.EXTRA_OPEN_URL, destination)
            }
        }
        return PendingIntent.getActivity(
            this,
            requestCode,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    private fun buildKeepAliveNotification(text: String): Notification =
        NotificationCompat.Builder(this, CH_KEEPALIVE)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("小手机")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(contentIntent())
            .addAction(
                0,
                "保活设置",
                PendingIntent.getActivity(
                    this,
                    71,
                    Intent(this, MainActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                        .putExtra(MainActivity.EXTRA_SHOW_KEEPALIVE_GUIDE, true),
                    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                ),
            )
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .build()

    private fun updateKeepAlive(text: String) {
        getSystemService(NotificationManager::class.java)
            .notify(NOTIF_FG_ID, buildKeepAliveNotification(text))
    }

    /**
     * 全屏来电通知：锁屏/熄屏直接弹 IncomingCallActivity，亮屏时是带
     * 接听/拒接按钮的 heads-up。振动循环 + 55s 超时未接由 CallAlert 管。
     */
    private fun showIncomingCallNotification(characterName: String, sessionId: String, callTs: Long) {
        val fullScreen = Intent(this, IncomingCallActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(IncomingCallActivity.EXTRA_SESSION_ID, sessionId)
            putExtra(IncomingCallActivity.EXTRA_CHARACTER_NAME, characterName)
            putExtra(IncomingCallActivity.EXTRA_CALL_TS, callTs)
        }
        val fullScreenPending = PendingIntent.getActivity(
            this, 60, fullScreen,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        fun buildAction(actionName: String, code: Int): PendingIntent = PendingIntent.getBroadcast(
            this, code,
            Intent(this, CallActionReceiver::class.java).apply {
                action = actionName
                putExtra(CallActionReceiver.EXTRA_SESSION_ID, sessionId)
                putExtra(CallActionReceiver.EXTRA_CALL_TS, callTs)
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = NotificationCompat.Builder(this, CH_CALLS)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(characterName)
            .setContentText("语音来电…")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setOngoing(true)
            .setAutoCancel(false)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setFullScreenIntent(fullScreenPending, true)
            .setContentIntent(fullScreenPending)
            .addAction(0, "拒接", buildAction(CallActionReceiver.ACTION_DECLINE, 61))
            .addAction(0, "接听", buildAction(CallActionReceiver.ACTION_ANSWER, 62))
            .build()
        getSystemService(NotificationManager::class.java).notify(CallAlert.NOTIF_CALL_ID, notification)
        CallAlert.start(this, sessionId, characterName) {
            // 超时未接：收场 + 换一条"未接来电"普通通知（正文消息本来就会进聊天）
            CallAlert.stop(this)
            runCatching { showMissedCallNotification(characterName) }
        }
    }

    private fun showMissedCallNotification(characterName: String) {
        val notification = NotificationCompat.Builder(this, CH_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(characterName)
            .setContentText("未接来电")
            .setAutoCancel(true)
            .setContentIntent(contentIntent())
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
        getSystemService(NotificationManager::class.java).notify(CallAlert.NOTIF_MISSED_ID, notification)
    }

    private fun showMessageNotification(title: String, body: String, targetUrl: String) {
        val now = System.currentTimeMillis()
        val sender = androidx.core.app.Person.Builder().setName(title).build()
        val history = synchronized(messageHistory) {
            val messages = messageHistory.getOrPut(title) { mutableListOf() }
            messages.add(body to now)
            while (messages.size > 5) messages.removeAt(0)
            messages.toList()
        }
        val style = NotificationCompat.MessagingStyle(sender)
            .setConversationTitle(title)
            .setGroupConversation(false)
        history.forEach { (message, timestamp) ->
            style.addMessage(message, timestamp, sender)
        }

        val notification = NotificationCompat.Builder(this, CH_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(style)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(
                NotificationCompat.Builder(this, CH_MESSAGES)
                    .setSmallIcon(R.drawable.ic_stat)
                    .setContentTitle("小手机")
                    .setContentText("收到一条新消息")
                    .setAutoCancel(true)
                    .build(),
            )
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)
            .setContentIntent(contentIntent(safeNotificationTarget(targetUrl), title.hashCode()))
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .build()

        // Stable per-character tag: new messages refresh that conversation's
        // notification and MessagingStyle keeps the latest five previews together.
        val tag = "float-message-" + title.hashCode()
        getSystemService(NotificationManager::class.java).notify(tag, 200, notification)
    }

    /** Only accept same-app relative destinations from push payloads. */
    private fun safeNotificationTarget(raw: String): String {
        val value = raw.trim()
        if (value.isEmpty() || value.startsWith("//")) return "/"
        val parsed = runCatching { android.net.Uri.parse(value) }.getOrNull() ?: return "/"
        if (parsed.isAbsolute || parsed.encodedAuthority != null) return "/"
        if (!value.startsWith("/")) return "/"
        return value.take(1500)
    }

    private fun sleepSec(sec: Long) {
        runCatching { Thread.sleep(sec * 1000) }
    }
}
