package app.floatphone.shell

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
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
 * 推送前台服务：连接用户自己的 Supabase Realtime。
 *
 * Float WebView 使用个人云 service_role 凭据向个人云网关注册本机设备；
 * Native 只保存公开 anon/publishable key，并订阅 shellpush:owner。
 * service_role 不进入原生持久化存储，也不会用于 WebSocket。
 * App 退到后台或进程被系统回收后，送达能力仍取决于前台服务和 vivo 后台策略。
 */
class PushService : Service() {

    companion object {
        private const val CH_KEEPALIVE = "shell_keepalive"
        private const val CH_MESSAGES = "shell_messages"
        private const val CH_CALLS = "shell_calls"
        private const val NOTIF_FG_ID = 1
        @Volatile private var running = false
        @Volatile private var instance: PushService? = null

        fun status(context: Context): String {
            val prefs = context.getSharedPreferences("float_shell_push", Context.MODE_PRIVATE)
            val service = instance
            val deviceId = prefs.getString("registered_device_id", "").orEmpty()
            val configured = prefs.getString("personal_supabase_url", "").orEmpty().isNotBlank()
                && prefs.getString("personal_anon_key", "").orEmpty().isNotBlank()
            return JSONObject()
                .put("ok", true)
                .put("serviceRunning", running)
                .put("configured", configured)
                .put("registered", configured && deviceId.isNotBlank())
                .put("deviceId", deviceId)
                .put("realtimeConnected", service?.realtimeConnected == true)
                .put("lastError", service?.lastConfigError ?: if (configured) "服务正在重启" else "尚未同步个人云配置")
                .toString()
        }

        fun start(context: Context) {
            if (running) return
            val intent = Intent(context, PushService::class.java)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent)
            else context.startService(intent)
        }

        /** Called by the trusted local WebView after it reads the user's own cloud settings. */
        fun configurePersonalPush(
            context: Context,
            supabaseUrl: String,
            anonKey: String,
            serviceKey: String,
            userId: String,
        ): Boolean {
            val parsed = runCatching { android.net.Uri.parse(supabaseUrl.trim().trimEnd('/')) }.getOrNull()
                ?: return false
            if (
                !parsed.scheme.equals("https", true)
                || parsed.host.isNullOrBlank()
                || !parsed.host!!.endsWith(".supabase.co", true)
                || parsed.port !in listOf(-1, 443)
                || anonKey.isBlank() || anonKey.length > 4096
                || serviceKey.isBlank() || serviceKey.length > 4096
                || userId != "owner"
            ) return false

            start(context)
            thread(name = "shell-personal-push-config") {
                var target: PushService? = null
                for (attempt in 0 until 50) {
                    target = instance
                    if (target != null) break
                    runCatching { Thread.sleep(100) }
                }
                target?.registerPersonalConfig(
                    parsed.toString().trimEnd('/'),
                    anonKey.trim(),
                    serviceKey.trim(),
                    userId,
                )
            }
            return true
        }

        fun clearPersonalPushConfig(context: Context): Boolean {
            context.getSharedPreferences("float_shell_push", Context.MODE_PRIVATE).edit()
                .remove("personal_supabase_url")
                .remove("personal_anon_key")
                .remove("personal_user_id")
                .remove("registered_device_id")
                .apply()
            instance?.socket?.cancel()
            instance?.loopThread?.interrupt()
            return true
        }
    }

    private val client = OkHttpClient.Builder()
        .pingInterval(25, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private var socket: WebSocket? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    @Volatile private var loopThread: Thread? = null
    private var stopped = false
    private var msgSeq = 2
    private var notifId = 100
    @Volatile private var lastConfigError = "推送配置尚未获取"
    @Volatile private var realtimeConnected = false
    // Keep a short in-memory conversation preview so repeated messages from one
    // character update a single heads-up thread instead of flooding the shade.
    private val messageHistory = LinkedHashMap<String, MutableList<Pair<String, Long>>>()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
        instance = this
        createChannels()
        startForeground(NOTIF_FG_ID, buildKeepAliveNotification("等待个人云配置…"))
        registerNetworkCallback()
        loopThread = thread(name = "shell-push-loop") { connectionLoop() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    override fun onDestroy() {
        stopped = true
        realtimeConnected = false
        running = false
        if (instance === this) instance = null
        socket?.cancel()
        networkCallback?.let { callback ->
            runCatching {
                (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager)
                    .unregisterNetworkCallback(callback)
            }
        }
        networkCallback = null
        super.onDestroy()
    }

    // ── 连接循环：拿配置 → 连 WS → 断线退避重连 ──
    private fun registerNetworkCallback() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
        val manager = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (!realtimeConnected) {
                    // A previous connection may still be waiting on a dead socket.
                    socket?.cancel()
                    loopThread?.interrupt()
                }
            }

            override fun onLost(network: Network) {
                if (realtimeConnected) {
                    lastConfigError = "网络已断开，等待恢复…"
                    realtimeConnected = false
                    updateKeepAlive(lastConfigError)
                    socket?.cancel()
                }
            }
        }
        runCatching {
            manager.registerDefaultNetworkCallback(callback)
            networkCallback = callback
        }.onFailure {
            lastConfigError = "网络状态监听不可用，将使用自动重连"
        }
    }


    private fun connectionLoop() {
        var backoffSec = 5L
        while (!stopped) {
            val config = fetchConfig()
            if (config == null) {
                updateKeepAlive("$lastConfigError，稍后重试")
                sleepSec(60); continue
            }
            val closedNormally = runSocket(config)
            if (stopped) break
            updateKeepAlive("$lastConfigError，重连中…")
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

    /**
     * Register against the user's personal Supabase gateway. The service_role key
     * is used only for this one HTTPS request and is never persisted by Android.
     */
    private fun registerPersonalConfig(
        supabaseUrl: String,
        anonKey: String,
        serviceKey: String,
        userId: String,
    ) {
        thread(name = "shell-personal-push-register") {
            try {
                val credentials = deviceCredentials()
                val body = JSONObject()
                    .put("deviceId", credentials.id)
                    .put("token", credentials.token)
                    .toString()
                    .toRequestBody("application/json".toMediaType())
                val request = Request.Builder()
                    .url("$supabaseUrl/functions/v1/ai-phone-push?action=shell-register")
                    .header("x-ai-phone-service-key", serviceKey)
                    .header("Accept", "application/json")
                    .post(body)
                    .build()
                val responseText = client.newCall(request).execute().use { response ->
                    val text = response.body?.string().orEmpty()
                    if (!response.isSuccessful) {
                        val detail = runCatching { JSONObject(text).optString("error") }.getOrDefault("")
                        throw IllegalStateException("HTTP ${response.code}" + if (detail.isNotBlank()) "（$detail）" else "")
                    }
                    text
                }
                val result = JSONObject(responseText)
                if (!result.optBoolean("ok") || result.optString("userId") != userId) {
                    throw IllegalStateException(result.optString("error").ifBlank { "个人云未确认设备注册" })
                }
                // anon key is public; service_role is deliberately not stored.
                getSharedPreferences("float_shell_push", MODE_PRIVATE).edit()
                    .putString("personal_supabase_url", supabaseUrl)
                    .putString("personal_anon_key", anonKey)
                    .putString("personal_user_id", userId)
                    .putString("registered_device_id", credentials.id)
                    .apply()
                lastConfigError = "个人 Supabase 设备注册成功"
                updateKeepAlive("个人云已连接，等待角色消息")
                socket?.cancel()
                loopThread?.interrupt()
            } catch (error: Exception) {
                lastConfigError = "个人云设备注册失败（${error.message ?: error.javaClass.simpleName}）"
                updateKeepAlive("$lastConfigError，检查个人云部署后重试")
            }
        }
    }

    /** Read only the public connection settings saved after personal-cloud registration. */
    private fun fetchConfig(): PushConfig? {
        return try {
            val prefs = getSharedPreferences("float_shell_push", MODE_PRIVATE)
            val url = prefs.getString("personal_supabase_url", "").orEmpty().trimEnd('/')
            val anonKey = prefs.getString("personal_anon_key", "").orEmpty()
            val userId = prefs.getString("personal_user_id", "").orEmpty()
            if (url.isBlank() || anonKey.isBlank() || userId != "owner") {
                lastConfigError = "尚未同步个人 Supabase 推送配置"
                return null
            }
            val credentials = deviceCredentials()
            val registeredDeviceId = prefs.getString("registered_device_id", "").orEmpty()
            if (registeredDeviceId != credentials.id) {
                lastConfigError = "设备尚未注册到当前个人云，请重新打开 Float 同步配置"
                return null
            }
            lastConfigError = "个人 Supabase 已连接"
            PushConfig(url, anonKey, userId)
        } catch (error: Exception) {
            lastConfigError = "读取个人云推送配置失败（${error.javaClass.simpleName}）"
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
                realtimeConnected = false
                lastConfigError = "Realtime WebSocket 已建立，正在加入消息频道…"
                updateKeepAlive(lastConfigError)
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
                    if (msg.optString("event") == "phx_reply" && msg.optString("ref") == "1") {
                        val payload = msg.optJSONObject("payload")
                        val joined = payload?.optString("status") == "ok"
                        realtimeConnected = joined
                        lastConfigError = if (joined) "Realtime 已连接，等待角色消息"
                            else "Realtime 频道加入失败（${payload?.optJSONObject("response")?.toString() ?: "未知原因"}）"
                        updateKeepAlive(lastConfigError)
                        return
                    }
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
                realtimeConnected = false
                normal = true
                lastConfigError = "Realtime 连接关闭（$code）"
                synchronized(lock) { done = true; lock.notifyAll() }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                realtimeConnected = false
                lastConfigError = "Realtime 连接失败" +
                    (response?.code?.let { " HTTP $it" } ?: "") +
                    (t.message?.takeIf { it.isNotBlank() }?.let { "（$it）" } ?: "")
                synchronized(lock) { done = true; lock.notifyAll() }
            }
        }

        realtimeConnected = false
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
