package app.floatphone.shell

import android.Manifest
import android.app.AppOpsManager
import android.app.AlertDialog
import android.app.usage.UsageStatsManager
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.BatteryManager
import android.os.Process
import android.os.PowerManager
import android.os.Bundle
import android.util.Base64
import android.util.Log
import android.webkit.ConsoleMessage
import android.os.Environment
import android.provider.MediaStore
import android.provider.DocumentsContract
import android.provider.Settings
import android.webkit.CookieManager
import android.content.IntentFilter
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.webkit.WebViewAssetLoader
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.ConcurrentHashMap

/**
 * Float 小手机安卓壳：全屏 WebView + 受用户授权的原生手机能力。
 * 网页只能从配置的 HTTPS 同源页面调用 AndroidShell。
 */
class MainActivity : AppCompatActivity() {

    companion object {
        val SITE_URL: String = BuildConfig.SITE_URL
        const val VERSION = "1.1.0"
        const val EXTRA_OPEN_URL = "open_url"
        const val EXTRA_SHOW_KEEPALIVE_GUIDE = "show_keepalive_guide"
        const val LOCAL_ORIGIN = "https://appassets.androidplatform.net"
        const val LOCAL_START_URL = "$LOCAL_ORIGIN/index.html"
    }

    private lateinit var webView: WebView
    private lateinit var assetLoader: WebViewAssetLoader
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var nativeBackCallback: OnBackInvokedCallback? = null
    private var keepAliveGuideShownThisSession = false
    private var returnedFromKeepAliveSettings = false
    // Keep the last successfully rendered local page so a broken static route
    // can always be escaped with Android back instead of trapping the WebView.
    private var lastSuccessfulMainFrameUrl: String? = null
    private var failedMainFrameUrl: String? = null
    // OpenCode Go may take longer on larger diary/tool prompts. The OkHttp defaults
    // are too aggressive for mobile networks; allow a full response window while
    // keeping connection establishment bounded.
    private val nativeHttpClient = OkHttpClient.Builder()
        .connectTimeout(30, java.util.concurrent.TimeUnit.SECONDS)
        .writeTimeout(60, java.util.concurrent.TimeUnit.SECONDS)
        .readTimeout(180, java.util.concurrent.TimeUnit.SECONDS)
        .callTimeout(240, java.util.concurrent.TimeUnit.SECONDS)
        .build()
    private val nativeHttpCalls = ConcurrentHashMap<String, okhttp3.Call>()

    private val startUrl: String
        get() = if (BuildConfig.LOCAL_UI) LOCAL_START_URL else SITE_URL

    private fun isSiteOrigin(uri: Uri): Boolean {
        if (BuildConfig.LOCAL_UI) {
            return uri.scheme.equals("https", ignoreCase = true)
                && uri.host.equals("appassets.androidplatform.net", ignoreCase = true)
        }
        val site = Uri.parse(SITE_URL)
        return uri.scheme.equals("https", ignoreCase = true)
            && uri.host.equals(site.host, ignoreCase = true)
            && (uri.port.takeIf { it != -1 } ?: 443) == (site.port.takeIf { it != -1 } ?: 443)
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback ?: return@registerForActivityResult
        filePathCallback = null
        val data = result.data?.data
        callback.onReceiveValue(if (data != null) arrayOf(data) else emptyArray())
    }

    private val folderPickerLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocumentTree()
    ) { uri ->
        if (uri != null) {
            runCatching {
                contentResolver.takePersistableUriPermission(
                    uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                )
                getSharedPreferences("float_phone_access", MODE_PRIVATE)
                    .getString("selected_tree_uri", null)
                    ?.let { runCatching { Uri.parse(it) }.getOrNull() }
                    ?.let { old ->
                        if (old != uri) runCatching {
                            contentResolver.releasePersistableUriPermission(
                                old, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                            )
                        }
                    }
                getSharedPreferences("float_phone_access", MODE_PRIVATE)
                    .edit().putString("selected_tree_uri", uri.toString()).apply()
                Toast.makeText(this, "文件夹授权已保存", Toast.LENGTH_SHORT).show()
            }.onFailure {
                Toast.makeText(this, "无法保存文件夹授权", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        PushService.start(this)
        showKeepAliveGuideIfNeeded()
    }

    private var pendingWebPermissionRequest: android.webkit.PermissionRequest? = null

    private val webPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { _ ->
        val request = pendingWebPermissionRequest ?: return@registerForActivityResult
        pendingWebPermissionRequest = null
        val granted = request.resources.filter { resource ->
            webResourcePermissions(resource).all {
                ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED
            }
        }
        if (granted.isEmpty()) request.deny() else request.grant(granted.toTypedArray())
    }

    private fun webResourcePermissions(resource: String): List<String> = when (resource) {
        android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE -> listOf(Manifest.permission.RECORD_AUDIO)
        android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE -> listOf(Manifest.permission.CAMERA)
        else -> emptyList()
    }

    override fun onResume() {
        super.onResume()
        runCatching { PhoneAlarmScheduler.rescheduleIfPermissionChanged(this) }
        if (::webView.isInitialized) {
            webView.post {
                webView.evaluateJavascript("window.dispatchEvent(new Event('float:android-resume'))", null)
            }
        }
        runCatching { PushService.start(this) }
        if (returnedFromKeepAliveSettings) {
            returnedFromKeepAliveSettings = false
            val power = getSystemService(Context.POWER_SERVICE) as PowerManager
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || power.isIgnoringBatteryOptimizations(packageName)) {
                getSharedPreferences("float_shell_push", MODE_PRIVATE)
                    .edit().putBoolean("keepalive_guide_confirmed", true).apply()
                Toast.makeText(this, "后台电池限制已放宽", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(this, "还可以继续在 vivo 设置中允许自启动和后台运行", Toast.LENGTH_LONG).show()
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, true)
        volumeControlStream = AudioManager.STREAM_MUSIC

        webView = WebView(this)
        if (BuildConfig.LOCAL_UI) {
            assetLoader = WebViewAssetLoader.Builder()
                .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
                .build()
        }
        setContentView(webView)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            userAgentString = "$userAgentString FloatShell/$VERSION"
        }
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
        webView.addJavascriptInterface(ShellBridge(), "AndroidShell")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): android.webkit.WebResourceResponse? {
                if (BuildConfig.LOCAL_UI && request.url.host.equals("appassets.androidplatform.net", ignoreCase = true)) {
                    val response = assetLoader.shouldInterceptRequest(request.url)
                    if (response != null) return response

                    // Next.js static export emits App Router pages as
                    // /route-name.html when trailingSlash is disabled, while
                    // the app navigates to the clean /route-name URL.
                    // Resolve extensionless local document routes to that file.
                    val requestPath = request.url.path.orEmpty()
                    val lastSegment = requestPath.substringAfterLast('/')
                    if (
                        request.method.equals("GET", ignoreCase = true)
                        && requestPath.isNotBlank()
                        && requestPath != "/"
                        && !lastSegment.contains(".")
                    ) {
                        val htmlUri = request.url.buildUpon()
                            .path("${requestPath.trimEnd('/')}.html")
                            .build()
                        val htmlResponse = assetLoader.shouldInterceptRequest(htmlUri)
                        if (htmlResponse != null) {
                            Log.i("FloatLocalAssets", "ROUTE_RESOLVED ${request.url} -> $htmlUri")
                            return htmlResponse
                        }
                    }
                    Log.e("FloatLocalAssets", "ASSET_NOT_FOUND ${request.method} ${request.url}")
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                val scheme = url.scheme ?: return false
                if (scheme == "http" || scheme == "https") {
                    if (isSiteOrigin(url)) return false
                    return runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)); true }.getOrDefault(true)
                }
                return runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)); true }.getOrDefault(true)
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: android.webkit.WebResourceError,
            ) {
                super.onReceivedError(view, request, error)
                if (request.isForMainFrame && isSiteOrigin(request.url)) {
                    failedMainFrameUrl = request.url.toString()
                }
                if (BuildConfig.LOCAL_UI) Log.e("FloatLocalAssets", "LOAD_ERROR ${request.url} code=${error.errorCode} ${error.description}")
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                errorResponse: android.webkit.WebResourceResponse,
            ) {
                super.onReceivedHttpError(view, request, errorResponse)
                if (BuildConfig.LOCAL_UI) Log.e("FloatLocalAssets", "HTTP_ERROR ${request.url} status=${errorResponse.statusCode}")
            }

            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                val pageUri = runCatching { Uri.parse(url) }.getOrNull() ?: return
                if (!isSiteOrigin(pageUri)) return
                if (failedMainFrameUrl != url) {
                    lastSuccessfulMainFrameUrl = url
                }
                view.evaluateJavascript("""
                    (function () {
                      // Install the native viewport adjustment once. Runtime diagnostics are kept in Logcat only.
                      // The native Activity keeps Android's status bar outside the WebView viewport. Mark the page as standalone so Float uses the system status-bar inset instead of reserving its own 48px simulated header gap.
                      document.documentElement.dataset.nativeShell = '1';
                      document.documentElement.dataset.pwaDisplayMode = 'standalone';
                      if (window.__floatNativeSplashInstalled) return;
                      window.__floatNativeSplashInstalled = true;
                      // The original mobile CSS media query requires coarse pointer + no hover.
                      // Some Android WebViews do not report that combination, leaving the
                      // phone mockup at its desktop design height. Force the native APK splash
                      // to use the actual viewport, without changing the hosted web experience.
                      var nativeSplashStyle = document.createElement('style');
                      nativeSplashStyle.id = 'float-android-splash-layout';
                      nativeSplashStyle.textContent = [
                        'html, body { width:100% !important; height:100% !important; min-height:100% !important; margin:0 !important; overflow:hidden !important; }',
                        '.app-root.splash-root { display:flex !important; position:fixed !important; inset:0 !important; width:100vw !important; height:100dvh !important; min-height:100dvh !important; margin:0 !important; padding:0 !important; overflow:hidden !important; background:#F1F2F6 !important; }',
                        '.splash-shell-wrap, .splash-shell-wrap .phone-case, .splash-shell-wrap .phone-frame, .splash-phone-screen { position:relative !important; width:100vw !important; height:100dvh !important; min-height:100dvh !important; max-height:100dvh !important; margin:0 !important; padding:0 !important; border:0 !important; border-radius:0 !important; box-shadow:none !important; background:#F1F2F6 !important; overflow:hidden !important; }',
                        '.splash-shell-wrap .phone-case, .splash-shell-wrap .phone-frame { background:transparent !important; }',
                        '.splash-animation-stage { position:absolute !important; inset:0 !important; width:100% !important; height:100% !important; }',
                        '.splash-animation-canvas { position:absolute !important; inset:0 !important; display:block !important; width:100% !important; height:100% !important; }'
                      ].join('');
                      (document.head || document.documentElement).appendChild(nativeSplashStyle);
                      window.setTimeout(function () { window.dispatchEvent(new Event('resize')); }, 80);
                      window.addEventListener('error', function (event) {
                        console.error('[FloatNative] window error', event.message, event.filename, event.lineno);
                      });
                      window.addEventListener('unhandledrejection', function (event) {
                        console.error('[FloatNative] unhandled rejection', event.reason);
                      });

                      if (window.__floatNativeDownloadInstalled) return;
                      window.__floatNativeDownloadInstalled = true;
                      document.addEventListener('click', function (event) {
                        var link = event.target && event.target.closest ? event.target.closest('a[download]') : null;
                        if (!link) return;
                        var href = link.href || '';
                        if (!href.startsWith('blob:') && !href.startsWith('data:')) return;
                        event.preventDefault();
                        event.stopImmediatePropagation();
                        var filename = link.getAttribute('download') || 'Float-export';
                        fetch(href).then(function (response) { return response.blob(); })
                          .then(function (blob) {
                            var reader = new FileReader();
                            reader.onloadend = function () {
                              var result = String(reader.result || '');
                              var comma = result.indexOf(',');
                              if (comma < 0 || !window.AndroidShell) { alert('文件读取失败，请重试'); return; }
                              var ok = window.AndroidShell.saveFile(result.substring(comma + 1), filename, blob.type || 'application/octet-stream');
                              if (!ok) alert('文件保存失败，请检查存储空间后重试');
                            };
                            reader.readAsDataURL(blob);
                          }).catch(function () { alert('文件导出失败，请重试'); });
                      }, true);
                    })();
                """.trimIndent(), null)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                if (BuildConfig.LOCAL_UI) {
                    Log.e("FloatWebConsole", "${message.messageLevel()} ${message.message()} (${message.sourceId()}:${message.lineNumber()})")
                }
                return true
            }

            override fun onPermissionRequest(request: android.webkit.PermissionRequest) {
                val supported = request.resources.filter { webResourcePermissions(it).isNotEmpty() }
                if (supported.isEmpty()) { request.deny(); return }
                val missing = supported.flatMap { webResourcePermissions(it) }.distinct()
                    .filter { ContextCompat.checkSelfPermission(this@MainActivity, it) != PackageManager.PERMISSION_GRANTED }
                if (missing.isEmpty()) { request.grant(supported.toTypedArray()); return }
                if (pendingWebPermissionRequest != null) { request.deny(); return }
                pendingWebPermissionRequest = request
                webPermissionLauncher.launch(missing.toTypedArray())
            }

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                filePathCallback?.onReceiveValue(emptyArray())
                filePathCallback = callback
                return runCatching { fileChooserLauncher.launch(params.createIntent()); true }
                    .getOrElse { filePathCallback = null; false }
            }
        }

        webView.setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            runCatching {
                if (url.startsWith("blob:") || url.startsWith("data:")) {
                    Toast.makeText(this, "正在导出…", Toast.LENGTH_SHORT).show()
                    return@DownloadListener
                }
                val request = DownloadManager.Request(Uri.parse(url)).apply {
                    addRequestHeader("User-Agent", userAgent)
                    addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url) ?: "")
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(
                        Environment.DIRECTORY_DOWNLOADS,
                        android.webkit.URLUtil.guessFileName(url, contentDisposition, mimeType),
                    )
                }
                (getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
                Toast.makeText(this, "已开始下载到「下载」目录", Toast.LENGTH_SHORT).show()
            }
        })

        // Android 13+ edge-back gestures are intercepted at the native
        // OnBackInvokedDispatcher overlay priority. This is intentionally above
        // WebView/default Activity handling so vivo's left-edge swipe cannot
        // finish the Activity before Float gets a chance to navigate.
        // Keep both back dispatch paths active. Some OEM gesture implementations
        // deliver predictive edge-back through OnBackInvokedDispatcher, while
        // others still route the completed gesture through AndroidX's
        // OnBackPressedDispatcher. Registering both prevents the Activity's
        // default finish behavior from becoming the OEM fallback.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = navigateBackInsideFloat()
        })
        if (Build.VERSION.SDK_INT >= 33) {
            val callback = OnBackInvokedCallback { navigateBackInsideFloat() }
            nativeBackCallback = callback
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_OVERLAY,
                callback
            )
        }

        webView.loadUrl(consumeOpenUrl(intent) ?: startUrl)
        ensurePushService()
        if (intent?.getBooleanExtra(EXTRA_SHOW_KEEPALIVE_GUIDE, false) == true) {
            intent.removeExtra(EXTRA_SHOW_KEEPALIVE_GUIDE)
            webView.post { showKeepAliveGuideIfNeeded(force = true) }
        }
    }

    private fun navigateBackInsideFloat() {
        if (!::webView.isInitialized) return

        // Ask Float's React shell first. Its app/modal state lives in memory,
        // not in WebView history, so history.length alone cannot tell whether
        // the user is on the desktop or inside an opened app.
        webView.evaluateJavascript(
            "(function(){try{var e=new CustomEvent('float:android-back',{detail:{handled:false}});window.dispatchEvent(e);return e.detail&&e.detail.handled?'handled':'unhandled';}catch(e){return 'unhandled';}})()"
        ) { result ->
            if (result == "\"handled\"") return@evaluateJavascript

            val currentUrl = webView.url
            if (!currentUrl.isNullOrBlank() && currentUrl == failedMainFrameUrl) {
                // A failed route must not become a dead end. Prefer the actual
                // previous WebView entry; if none exists, restore the last page
                // that finished loading successfully.
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    val fallback = lastSuccessfulMainFrameUrl ?: LOCAL_START_URL
                    if (fallback != currentUrl) webView.loadUrl(fallback)
                    else Toast.makeText(this, "已经在 Float 首页", Toast.LENGTH_SHORT).show()
                }
                failedMainFrameUrl = null
                return@evaluateJavascript
            }

            // Fall back to genuine document navigation only when Float has
            // no in-memory layer to close. Never finish the Activity at root.
            if (webView.canGoBack()) {
                webView.goBack()
            } else {
                Toast.makeText(this, "已经在 Float 首页", Toast.LENGTH_SHORT).show()
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.getBooleanExtra(EXTRA_SHOW_KEEPALIVE_GUIDE, false)) {
            intent.removeExtra(EXTRA_SHOW_KEEPALIVE_GUIDE)
            showKeepAliveGuideIfNeeded(force = true)
        }
        val target = consumeOpenUrl(intent) ?: return
        webView.loadUrl(target)
    }

    private fun consumeOpenUrl(intent: Intent?): String? {
        val target = intent?.getStringExtra(EXTRA_OPEN_URL) ?: return null
        intent.removeExtra(EXTRA_OPEN_URL)
        val targetUri = runCatching { Uri.parse(target) }.getOrNull() ?: return null
        return target.takeIf { isSiteOrigin(targetUri) }
    }

    private fun ensurePushService() {
        // The native push transport is independent of the UI origin. Standalone
        // local-UI APKs still use PUSH_SERVER_URL for device registration and
        // Supabase Realtime, so they must start the same native receiver.
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            PushService.start(this)
            showKeepAliveGuideIfNeeded()
        }
    }

    private fun showKeepAliveGuideIfNeeded(force: Boolean = false) {
        if (isFinishing || isDestroyed || (keepAliveGuideShownThisSession && !force)) return
        val prefs = getSharedPreferences("float_shell_push", MODE_PRIVATE)
        if (!force && prefs.getBoolean("keepalive_guide_confirmed", false)) return
        val lastDismissed = prefs.getLong("keepalive_guide_dismissed_at", 0L)
        if (!force && System.currentTimeMillis() - lastDismissed < 24L * 60L * 60L * 1000L) return
        keepAliveGuideShownThisSession = true

        AlertDialog.Builder(this)
            .setTitle("开启 Float 后台保活")
            .setMessage(
                "为了让角色在 Float 退到后台、锁屏后仍能发送消息，需要允许后台连接。\n\n" +
                    "建议 vivo 手机完成两项设置：\n" +
                    "① 电池与性能 / 后台耗电管理：允许 Float 高耗电运行或不限制后台活动。\n" +
                    "② 应用管理 / 自启动：允许 Float 自启动；并在多任务界面锁定 Float。\n\n" +
                    "系统会保留一条低打扰的「后台连接」通知。省电模式或系统强制停止仍可能中断连接。"
            )
            .setPositiveButton("允许后台运行") { _, _ ->
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    val power = getSystemService(Context.POWER_SERVICE) as PowerManager
                    if (!power.isIgnoringBatteryOptimizations(packageName)) {
                        returnedFromKeepAliveSettings = true
                        runCatching {
                            startActivity(
                                Intent(
                                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                    Uri.parse("package:$packageName")
                                )
                            )
                        }.onFailure {
                            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
                        }
                    } else {
                        prefs.edit().putBoolean("keepalive_guide_confirmed", true).apply()
                        Toast.makeText(this, "系统电池限制已放宽", Toast.LENGTH_SHORT).show()
                    }
                } else {
                    prefs.edit().putBoolean("keepalive_guide_confirmed", true).apply()
                }
            }
            .setNeutralButton("打开应用设置") { _, _ ->
                returnedFromKeepAliveSettings = true
                runCatching {
                    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
                }
            }
            .setNegativeButton("稍后") { _, _ ->
                prefs.edit().putLong("keepalive_guide_dismissed_at", System.currentTimeMillis()).apply()
            }
            .setOnCancelListener {
                prefs.edit().putLong("keepalive_guide_dismissed_at", System.currentTimeMillis()).apply()
            }
            .show()
    }

    override fun onDestroy() {
        if (Build.VERSION.SDK_INT >= 33) {
            nativeBackCallback?.let { callback ->
                onBackInvokedDispatcher.unregisterOnBackInvokedCallback(callback)
            }
            nativeBackCallback = null
        }
        CookieManager.getInstance().flush()
        webView.destroy()
        super.onDestroy()
    }

    private fun hasUsageStatsAccess(): Boolean {
        val appOps = getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
        return appOps.checkOpNoThrow(
            AppOpsManager.OPSTR_GET_USAGE_STATS,
            Process.myUid(),
            packageName
        ) == AppOpsManager.MODE_ALLOWED
    }

    private fun sendScreenCaptureResult(requestId: String, base64: String?, error: String?) {
        val detail = JSONObject()
            .put("requestId", requestId)
            .put("mimeType", "image/jpeg")
            .put("dataBase64", base64 ?: JSONObject.NULL)
            .put("error", error ?: JSONObject.NULL)
        webView.post {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('float:native-screen-capture',{detail:$detail}));",
                null
            )
        }
    }

    private fun sendNativeHttpEvent(event: JSONObject) {
        runOnUiThread {
            if (::webView.isInitialized) {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('float:native-http',{detail:$event}));",
                    null
                )
            }
        }
    }

    inner class ShellBridge {
        @JavascriptInterface
        fun showKeepAliveGuide() {
            runOnUiThread { showKeepAliveGuideIfNeeded(force = true) }
        }

        /**
         * Direct device-to-OpenCode Go HTTP transport. Requests are restricted to
         * the official HTTPS Go API host/path; API keys never pass through our server.
         */
        @JavascriptInterface
        fun requestOpenCodeHttp(
            requestId: String,
            method: String,
            url: String,
            headersJson: String,
            body: String
        ): Boolean {
            val safeId = requestId.take(80).takeIf { it.matches(Regex("[A-Za-z0-9_.-]+")) } ?: return false
            val safeMethod = method.uppercase()
            if (safeMethod != "GET" && safeMethod != "POST") return false
            if (body.toByteArray(Charsets.UTF_8).size > 16 * 1024 * 1024) return false

            val target = runCatching { Uri.parse(url) }.getOrNull() ?: return false
            if (
                !target.scheme.equals("https", ignoreCase = true)
                || !target.host.equals("opencode.ai", ignoreCase = true)
                || target.port !in listOf(-1, 443)
                || !(target.path ?: "").startsWith("/inference/go/")
                || (target.encodedAuthority ?: "").contains("@")
            ) return false

            val headerValues = runCatching { JSONObject(headersJson) }.getOrNull() ?: return false
            if (headersJson.length > 32768) return false
            val requestBuilder = Request.Builder().url(url)
            val forbiddenHeaders = setOf(
                "host", "content-length", "connection", "transfer-encoding",
                "proxy-authorization", "proxy-connection", "cookie", "origin", "referer"
            )
            val iterator = headerValues.keys()
            while (iterator.hasNext()) {
                val name = iterator.next()
                val value = headerValues.optString(name, "")
                if (
                    !name.matches(Regex("[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}"))
                    || name.lowercase() in forbiddenHeaders
                    || value.length > 8192
                    || value.contains("\\r") || value.contains("\\n")
                ) return false
                requestBuilder.header(name, value)
            }

            val authorization = headerValues.optString("authorization", "")
            if (!authorization.startsWith("Bearer ") || authorization.length > 2055) return false

            val request = if (safeMethod == "GET") {
                requestBuilder.get().build()
            } else {
                val contentType = headerValues.optString("content-type", "application/json")
                val mediaType = runCatching { contentType.toMediaType() }.getOrNull() ?: return false
                requestBuilder.post(body.toRequestBody(mediaType)).build()
            }

            return try {
                val call = nativeHttpClient.newCall(request)
                nativeHttpCalls[safeId] = call
                call.enqueue(object : okhttp3.Callback {
                    override fun onFailure(call: okhttp3.Call, error: java.io.IOException) {
                        nativeHttpCalls.remove(safeId)
                        if (!call.isCanceled()) {
                            sendNativeHttpEvent(JSONObject()
                                .put("requestId", safeId)
                                .put("type", "error")
                                .put("error", error.message ?: "网络连接失败"))
                        }
                    }

                    override fun onResponse(call: okhttp3.Call, response: okhttp3.Response) {
                        try {
                            response.use { result ->
                                sendNativeHttpEvent(JSONObject()
                                    .put("requestId", safeId)
                                    .put("type", "headers")
                                    .put("status", result.code)
                                    .put("statusText", result.message)
                                    .put("contentType", result.header("Content-Type", "")))

                                val input = result.body?.byteStream()
                                if (input != null) {
                                    input.use { stream ->
                                        val buffer = ByteArray(8192)
                                        while (true) {
                                            if (call.isCanceled()) break
                                            val count = stream.read(buffer)
                                            if (count < 0) break
                                            val chunk = Base64.encodeToString(buffer, 0, count, Base64.NO_WRAP)
                                            sendNativeHttpEvent(JSONObject()
                                                .put("requestId", safeId)
                                                .put("type", "chunk")
                                                .put("data", chunk))
                                        }
                                    }
                                }
                                if (!call.isCanceled()) {
                                    sendNativeHttpEvent(JSONObject()
                                        .put("requestId", safeId)
                                        .put("type", "done"))
                                }
                            }
                        } catch (error: Exception) {
                            if (!call.isCanceled()) {
                                sendNativeHttpEvent(JSONObject()
                                    .put("requestId", safeId)
                                    .put("type", "error")
                                    .put("error", error.message ?: "读取响应数据失败"))
                            }
                        } finally {
                            nativeHttpCalls.remove(safeId)
                        }
                    }
                })
                true
            } catch (_: Exception) {
                nativeHttpCalls.remove(safeId)
                false
            }
        }

        @JavascriptInterface
        fun cancelNativeHttp(requestId: String) {
            val safeId = requestId.take(80)
            nativeHttpCalls.remove(safeId)?.cancel()
        }
        /** HTTPS backend used by this APK for server-only deployment endpoints. */
        @JavascriptInterface
        fun getPushServerUrl(): String = BuildConfig.PUSH_SERVER_URL
        /** Connect the native receiver to the user's own Supabase project. */
        @JavascriptInterface
        fun configurePersonalPush(supabaseUrl: String, anonKey: String, serviceKey: String, userId: String): Boolean {
            val page = runCatching { Uri.parse(webView.url ?: "") }.getOrNull() ?: return false
            if (!isSiteOrigin(page)) return false
            return PushService.configurePersonalPush(this@MainActivity, supabaseUrl, anonKey, serviceKey, userId)
        }

        @JavascriptInterface
        fun getPersonalPushStatus(): String {
            val page = runCatching { Uri.parse(webView.url ?: "") }.getOrNull()
                ?: return """{"ok":false,"error":"invalid_page"}"""
            if (!isSiteOrigin(page)) return """{"ok":false,"error":"untrusted_origin"}"""
            val status = JSONObject(PushService.status(this@MainActivity))
            status.put(
                "notificationPermission",
                Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(
                    this@MainActivity, Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED,
            )
            return status.toString()
        }

        @JavascriptInterface
        fun clearPersonalPushConfig(): Boolean {
            val page = runCatching { Uri.parse(webView.url ?: "") }.getOrNull() ?: return false
            if (!isSiteOrigin(page)) return false
            return PushService.clearPersonalPushConfig(this@MainActivity)
        }


        @JavascriptInterface
        fun getVersion(): String = VERSION

        /** Battery data is local to the device and does not require a runtime permission. */
        @JavascriptInterface
        fun getBatteryInfo(): String {
            val battery = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
                ?: return JSONObject().put("available", false).toString()
            val level = battery.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = battery.getIntExtra(BatteryManager.EXTRA_SCALE, 100).coerceAtLeast(1)
            val status = battery.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
            val plugged = battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
            return JSONObject()
                .put("available", level >= 0)
                .put("level", level)
                .put("scale", scale)
                .put("percent", if (level >= 0) (level * 100f / scale).toInt() else JSONObject.NULL)
                .put("charging", status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL)
                .put("status", status)
                .put("plugged", plugged)
                .put("temperatureC", battery.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, -1) / 10.0)
                .put("voltageMv", battery.getIntExtra(BatteryManager.EXTRA_VOLTAGE, -1))
                .toString()
        }

        /** Usage access is a special Android permission that the user enables in Settings. */
        @JavascriptInterface
        fun hasUsageAccess(): Boolean = hasUsageStatsAccess()

        @JavascriptInterface
        fun requestUsageAccess(): Boolean {
            runOnUiThread {
                runCatching { startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)) }
                    .onFailure { Toast.makeText(this@MainActivity, "无法打开使用情况访问设置", Toast.LENGTH_SHORT).show() }
            }
            return true
        }

        /** Returns per-app foreground time for the requested recent number of days (1..30). */
        @JavascriptInterface
        fun getAppUsageStats(days: Int): String {
            if (!hasUsageStatsAccess()) {
                return JSONObject().put("ok", false).put("error", "usage_access_not_granted").toString()
            }
            return try {
                val now = System.currentTimeMillis()
                val safeDays = days.coerceIn(1, 30)
                val start = now - safeDays * 24L * 60L * 60L * 1000L
                val manager = getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
                val stats = manager.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, start, now)
                val totals = linkedMapOf<String, Pair<Long, Long>>()
                stats.orEmpty().forEach { item ->
                    val old = totals[item.packageName] ?: (0L to 0L)
                    totals[item.packageName] = (old.first + item.totalTimeInForeground) to maxOf(old.second, item.lastTimeUsed)
                }
                val rows = JSONArray()
                totals.entries
                    .filter { it.value.first > 0L }
                    .sortedByDescending { it.value.first }
                    .take(40)
                    .forEach { (packageName, values) ->
                        rows.put(JSONObject()
                            .put("packageName", packageName)
                            .put("foregroundTimeMs", values.first)
                            .put("lastUsedAt", values.second))
                    }
                JSONObject()
                    .put("ok", true)
                    .put("days", safeDays)
                    .put("from", start)
                    .put("to", now)
                    .put("apps", rows)
                    .toString()
            } catch (error: Exception) {
                JSONObject().put("ok", false).put("error", error.message ?: "usage_query_failed").toString()
            }
        }

        /**
         * Starts a one-time capture only after an in-app confirmation.
         * The screenshot is delivered to the page as a base64 JPEG event.
         */
        @JavascriptInterface
        fun captureScreenOnce(requestId: String): Boolean {
            val safeRequestId = requestId.take(80).filter { it.isLetterOrDigit() || it in "-_." }
            if (safeRequestId.isBlank()) return false
            runOnUiThread {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                    sendScreenCaptureResult(safeRequestId, null, "当前 Android 版本不支持屏幕截图")
                    return@runOnUiThread
                }
                val service = FloatAccessibilityService.instance
                if (service == null) {
                    AlertDialog.Builder(this@MainActivity)
                        .setTitle("需要开启手机辅助权限")
                        .setMessage("要读取当前屏幕，请先在系统设置中启用 Float 手机操作服务。开启后仍需每次确认截图。")
                        .setNegativeButton("取消") { _, _ ->
                            sendScreenCaptureResult(safeRequestId, null, "用户取消")
                        }
                        .setPositiveButton("前往设置") { _, _ ->
                            sendScreenCaptureResult(safeRequestId, null, "请开启辅助服务后重新发起截图")
                            runCatching { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
                        }
                        .show()
                    return@runOnUiThread
                }
                AlertDialog.Builder(this@MainActivity)
                    .setTitle("允许角色读取当前屏幕？")
                    .setMessage("本次会截取此刻屏幕并交给当前对话中的 AI。屏幕可能包含通知、聊天内容或其他隐私信息。只截取这一次，不会在后台持续录屏。")
                    .setNegativeButton("不允许") { _, _ ->
                        sendScreenCaptureResult(safeRequestId, null, "用户拒绝屏幕读取")
                    }
                    .setPositiveButton("允许一次") { _, _ ->
                        service.captureScreenOnce { image ->
                            if (image == null) {
                                sendScreenCaptureResult(safeRequestId, null, "屏幕截图失败")
                            } else {
                                sendScreenCaptureResult(safeRequestId, image, null)
                            }
                        }
                    }
                    .show()
            }
            return true
        }

        private fun hasCalendarPermission(): Boolean {
            return ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED
                && ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.WRITE_CALENDAR) == PackageManager.PERMISSION_GRANTED
        }

        private fun calendarPermissionResult(): String {
            if (!hasCalendarPermission()) {
                runOnUiThread {
                    requestPermissions(
                        arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR),
                        7102
                    )
                }
                return JSONObject().put("ok", false).put("error", "calendar_permission_required")
                    .put("message", "请在系统弹窗中允许 Float 访问日历，然后重新发起操作。").toString()
            }
            return ""
        }

        /** Read events from the Android system calendar. Times are Unix milliseconds. */
        @JavascriptInterface
        fun listSchedules(startMs: Long, endMs: Long): String {
            calendarPermissionResult().takeIf { it.isNotBlank() }?.let { return it }
            return runCatching {
                val start = if (startMs > 0L) startMs else System.currentTimeMillis() - 30L * 86400000L
                val end = if (endMs > start) endMs else System.currentTimeMillis() + 180L * 86400000L
                val uri = android.provider.CalendarContract.Instances.CONTENT_URI.buildUpon()
                    .appendPath(start.toString()).appendPath(end.toString()).build()
                val rows = JSONArray()
                contentResolver.query(
                    uri,
                    arrayOf(
                        android.provider.CalendarContract.Instances.EVENT_ID,
                        android.provider.CalendarContract.Instances.TITLE,
                        android.provider.CalendarContract.Instances.DESCRIPTION,
                        android.provider.CalendarContract.Instances.BEGIN,
                        android.provider.CalendarContract.Instances.END,
                        android.provider.CalendarContract.Instances.EVENT_LOCATION,
                        android.provider.CalendarContract.Instances.ALL_DAY
                    ),
                    null, null, android.provider.CalendarContract.Instances.BEGIN + " ASC"
                )?.use { cursor ->
                    var count = 0
                    while (cursor.moveToNext() && count < 300) {
                        rows.put(JSONObject()
                            .put("id", cursor.getLong(0))
                            .put("title", cursor.getString(1) ?: "")
                            .put("description", cursor.getString(2) ?: "")
                            .put("startMs", cursor.getLong(3))
                            .put("endMs", cursor.getLong(4))
                            .put("location", cursor.getString(5) ?: "")
                            .put("allDay", cursor.getInt(6) != 0))
                        count++
                    }
                }
                JSONObject().put("ok", true).put("events", rows).put("startMs", start).put("endMs", end).toString()
            }.getOrElse { JSONObject().put("ok", false).put("error", it.message ?: "calendar_query_failed").toString() }
        }

        /** Add a real event to the first writable visible Android calendar. */
        @JavascriptInterface
        fun addSchedule(title: String, description: String, startMs: Long, endMs: Long, location: String): String {
            calendarPermissionResult().takeIf { it.isNotBlank() }?.let { return it }
            if (title.isBlank() || startMs <= 0L || endMs <= startMs) {
                return JSONObject().put("ok", false).put("error", "invalid_schedule").toString()
            }
            return runCatching {
                var calendarId = -1L
                contentResolver.query(
                    android.provider.CalendarContract.Calendars.CONTENT_URI,
                    arrayOf(android.provider.CalendarContract.Calendars._ID),
                    android.provider.CalendarContract.Calendars.VISIBLE + "=1 AND " +
                        android.provider.CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL + ">=?",
                    arrayOf(android.provider.CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR.toString()),
                    android.provider.CalendarContract.Calendars.IS_PRIMARY + " DESC"
                )?.use { if (it.moveToFirst()) calendarId = it.getLong(0) }
                if (calendarId < 0L) return@runCatching JSONObject().put("ok", false).put("error", "no_writable_calendar").toString()
                val values = ContentValues().apply {
                    put(android.provider.CalendarContract.Events.CALENDAR_ID, calendarId)
                    put(android.provider.CalendarContract.Events.TITLE, title.take(200))
                    put(android.provider.CalendarContract.Events.DESCRIPTION, description.take(4000))
                    put(android.provider.CalendarContract.Events.DTSTART, startMs)
                    put(android.provider.CalendarContract.Events.DTEND, endMs)
                    put(android.provider.CalendarContract.Events.EVENT_TIMEZONE, java.util.TimeZone.getDefault().id)
                    put(android.provider.CalendarContract.Events.EVENT_LOCATION, location.take(500))
                    put(android.provider.CalendarContract.Events.HAS_ALARM, 1)
                }
                val eventUri = contentResolver.insert(android.provider.CalendarContract.Events.CONTENT_URI, values)
                    ?: return@runCatching JSONObject().put("ok", false).put("error", "calendar_insert_failed").toString()
                val eventId = android.content.ContentUris.parseId(eventUri)
                val reminder = ContentValues().apply {
                    put(android.provider.CalendarContract.Reminders.EVENT_ID, eventId)
                    put(android.provider.CalendarContract.Reminders.MINUTES, 10)
                    put(android.provider.CalendarContract.Reminders.METHOD, android.provider.CalendarContract.Reminders.METHOD_ALERT)
                }
                runCatching { contentResolver.insert(android.provider.CalendarContract.Reminders.CONTENT_URI, reminder) }
                JSONObject().put("ok", true).put("id", eventId).put("message", "已写入系统日历，并设置提前 10 分钟提醒").toString()
            }.getOrElse { JSONObject().put("ok", false).put("error", it.message ?: "calendar_insert_failed").toString() }
        }

        /** Update an existing event by the stable event ID returned from listSchedules. */
        @JavascriptInterface
        fun changeSchedule(eventId: Long, title: String, description: String, startMs: Long, endMs: Long, location: String): String {
            calendarPermissionResult().takeIf { it.isNotBlank() }?.let { return it }
            if (eventId <= 0L || title.isBlank() || startMs <= 0L || endMs <= startMs) {
                return JSONObject().put("ok", false).put("error", "invalid_schedule").toString()
            }
            return runCatching {
                val values = ContentValues().apply {
                    put(android.provider.CalendarContract.Events.TITLE, title.take(200))
                    put(android.provider.CalendarContract.Events.DESCRIPTION, description.take(4000))
                    put(android.provider.CalendarContract.Events.DTSTART, startMs)
                    put(android.provider.CalendarContract.Events.DTEND, endMs)
                    put(android.provider.CalendarContract.Events.EVENT_TIMEZONE, java.util.TimeZone.getDefault().id)
                    put(android.provider.CalendarContract.Events.EVENT_LOCATION, location.take(500))
                }
                val uri = android.content.ContentUris.withAppendedId(android.provider.CalendarContract.Events.CONTENT_URI, eventId)
                val changed = contentResolver.update(uri, values, null, null)
                JSONObject().put("ok", changed > 0).put("id", eventId).put("changed", changed)
                    .put("error", if (changed > 0) JSONObject.NULL else "event_not_found").toString()
            }.getOrElse { JSONObject().put("ok", false).put("error", it.message ?: "calendar_update_failed").toString() }
        }

        @JavascriptInterface
        fun deleteSchedule(eventId: Long): String {
            calendarPermissionResult().takeIf { it.isNotBlank() }?.let { return it }
            if (eventId <= 0L) return JSONObject().put("ok", false).put("error", "invalid_event_id").toString()
            return runCatching {
                val uri = android.content.ContentUris.withAppendedId(android.provider.CalendarContract.Events.CONTENT_URI, eventId)
                val deleted = contentResolver.delete(uri, null, null)
                JSONObject().put("ok", deleted > 0).put("id", eventId).put("deleted", deleted)
                    .put("error", if (deleted > 0) JSONObject.NULL else "event_not_found").toString()
            }.getOrElse { JSONObject().put("ok", false).put("error", it.message ?: "calendar_delete_failed").toString() }
        }

        @JavascriptInterface
        fun readSensor(kind: String): String {
            if (kind == "steps" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
                ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.ACTIVITY_RECOGNITION) != PackageManager.PERMISSION_GRANTED) {
                runOnUiThread { requestPermissions(arrayOf(Manifest.permission.ACTIVITY_RECOGNITION), 7104) }
                return JSONObject().put("ok", false).put("error", "activity_recognition_permission_required")
                    .put("message", "请在系统弹窗中允许 Float 读取身体活动数据，然后重新询问。").toString()
            }
            return PhoneSensorReader.read(this@MainActivity, kind).toString()
        }

        @JavascriptInterface
        fun getPhoneLocation(): String {
            val fine = ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            val coarse = ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
            if (!fine && !coarse) {
                runOnUiThread {
                    requestPermissions(
                        arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                        7103
                    )
                }
                return JSONObject().put("ok", false).put("error", "location_permission_required")
                    .put("message", "请在系统弹窗中允许 Float 使用位置信息，然后重新询问。").toString()
            }
            return PhoneLocationReader.read(this@MainActivity, 60).toString()
        }

        @JavascriptInterface
        fun listAlarms(): String = PhoneAlarmScheduler.list(this@MainActivity).toString()

        @JavascriptInterface
        fun addAlarm(label: String, hour: Int, minute: Int, repeatDaysJson: String): String {
            val days = runCatching { JSONArray(repeatDaysJson) }.getOrElse { JSONArray() }
            return PhoneAlarmScheduler.add(this@MainActivity, label, hour, minute, days).toString()
        }

        @JavascriptInterface
        fun changeAlarm(id: String, label: String, hour: Int, minute: Int, repeatDaysJson: String, enabled: Boolean): String {
            val days = runCatching { JSONArray(repeatDaysJson) }.getOrElse { JSONArray() }
            return PhoneAlarmScheduler.change(this@MainActivity, id, label, hour, minute, days, enabled).toString()
        }

        @JavascriptInterface
        fun deleteAlarm(id: String): String = PhoneAlarmScheduler.delete(this@MainActivity, id).toString()

        @JavascriptInterface
        fun requestExactAlarmPermission(): Boolean {
            PhoneAlarmScheduler.requestExactPermission(this@MainActivity)
            return true
        }

        @JavascriptInterface
        fun saveFile(base64Data: String, requestedName: String, requestedMimeType: String): Boolean {
            return try {
                if (base64Data.length > 56 * 1024 * 1024) return false
                val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                if (bytes.isEmpty() || bytes.size > 40 * 1024 * 1024) return false
                val safeName = requestedName.substringAfterLast('/').substringAfterLast('\\')
                    .replace(Regex("[^A-Za-z0-9._一-龥-]"), "_").take(120).ifBlank { "Float-export" }
                val mimeType = requestedMimeType.takeIf { it.matches(Regex("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+")) }
                    ?: "application/octet-stream"
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, mimeType)
                        put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Float")
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return false
                    contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                        ?: run { contentResolver.delete(uri, null, null); return false }
                    values.clear()
                    values.put(MediaStore.Downloads.IS_PENDING, 0)
                    contentResolver.update(uri, values, null, null)
                } else {
                    val directory = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: return false
                    if (!directory.exists()) directory.mkdirs()
                    java.io.File(directory, safeName).writeBytes(bytes)
                }
                runOnUiThread { Toast.makeText(this@MainActivity, "文件已保存到下载/Float", Toast.LENGTH_LONG).show() }
                true
            } catch (_: Exception) { false }
        }


        /** 由用户主动选择一个文件夹，并保存 Android 持久授权。 */
        @JavascriptInterface
        fun openFolderPicker() {
            runOnUiThread { folderPickerLauncher.launch(null) }
        }

        @JavascriptInterface
        fun clearSelectedFolder() {
            selectedTreeUri()?.let { old ->
                runCatching {
                    contentResolver.releasePersistableUriPermission(
                        old, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    )
                }
            }
            getSharedPreferences("float_phone_access", MODE_PRIVATE).edit().remove("selected_tree_uri").apply()
        }

        @JavascriptInterface
        fun getSelectedFolderId(): String {
            val tree = selectedTreeUri() ?: return ""
            return runCatching { DocumentsContract.getTreeDocumentId(tree) }.getOrDefault("")
        }

        @JavascriptInterface
        fun getSelectedFolderName(): String {
            val tree = selectedTreeUri() ?: return ""
            return runCatching {
                val root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
                contentResolver.query(root, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)
                    ?.use { if (it.moveToFirst()) it.getString(0) ?: "已授权文件夹" else "已授权文件夹" }
                    ?: "已授权文件夹"
            }.getOrDefault("已授权文件夹")
        }

        @JavascriptInterface
        fun listFolder(documentId: String): String {
            val tree = selectedTreeUri() ?: return """{"ok":false,"error":"folder_not_selected"}"""
            return try {
                safeDocumentUri(tree, documentId) ?: return """{"ok":false,"error":"invalid_folder"}"""
                val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, documentId)
                val rows = JSONArray()
                contentResolver.query(
                    children,
                    arrayOf(
                        DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                        DocumentsContract.Document.COLUMN_MIME_TYPE,
                        DocumentsContract.Document.COLUMN_SIZE,
                        DocumentsContract.Document.COLUMN_LAST_MODIFIED
                    ),
                    null, null, DocumentsContract.Document.COLUMN_DISPLAY_NAME + " ASC"
                )?.use { cursor ->
                    var count = 0
                    while (cursor.moveToNext() && count < 300) {
                        val id = cursor.getString(0) ?: continue
                        val mime = cursor.getString(2) ?: "application/octet-stream"
                        rows.put(JSONObject()
                            .put("id", id)
                            .put("name", cursor.getString(1) ?: "未命名")
                            .put("mimeType", mime)
                            .put("isDirectory", mime == DocumentsContract.Document.MIME_TYPE_DIR)
                            .put("size", if (cursor.isNull(3)) JSONObject.NULL else cursor.getLong(3))
                            .put("modified", if (cursor.isNull(4)) JSONObject.NULL else cursor.getLong(4)))
                        count++
                    }
                }
                JSONObject().put("ok", true).put("parentId", documentId).put("items", rows).toString()
            } catch (_: Exception) {
                """{"ok":false,"error":"list_failed"}"""
            }
        }

        @JavascriptInterface
        fun readDocumentBase64(documentId: String): String {
            val tree = selectedTreeUri() ?: return ""
            val uri = safeDocumentUri(tree, documentId) ?: return ""
            return try {
                contentResolver.openInputStream(uri)?.use { input ->
                    val output = java.io.ByteArrayOutputStream()
                    val buffer = ByteArray(8192)
                    var total = 0
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        total += read
                        if (total > 20 * 1024 * 1024) return ""
                        output.write(buffer, 0, read)
                    }
                    Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
                } ?: ""
            } catch (_: Exception) { "" }
        }

        @JavascriptInterface
        fun overwriteDocument(documentId: String, base64Data: String): Boolean {
            val tree = selectedTreeUri() ?: return false
            val target = safeDocumentUri(tree, documentId) ?: return false
            return try {
                if (base64Data.length > 28 * 1024 * 1024) return false
                val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                if (bytes.size > 20 * 1024 * 1024) return false
                val mime = contentResolver.getType(target) ?: return false
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) return false
                contentResolver.openOutputStream(target, "wt")?.use { it.write(bytes) } ?: return false
                true
            } catch (_: Exception) { false }
        }

        @JavascriptInterface
        fun createDocument(parentDocumentId: String, requestedName: String, requestedMimeType: String, base64Data: String): Boolean {
            val tree = selectedTreeUri() ?: return false
            val parent = safeDocumentUri(tree, parentDocumentId) ?: return false
            return try {
                if (base64Data.length > 28 * 1024 * 1024) return false
                val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                if (bytes.size > 20 * 1024 * 1024) return false
                val name = requestedName.substringAfterLast('/').substringAfterLast('\\')
                    .replace(Regex("[^A-Za-z0-9._一-龥-]"), "_").take(120).ifBlank { "Float-note.txt" }
                val mime = requestedMimeType.takeIf { it.matches(Regex("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+")) }
                    ?: "application/octet-stream"
                val target = DocumentsContract.createDocument(contentResolver, parent, mime, name) ?: return false
                contentResolver.openOutputStream(target, "w")?.use { it.write(bytes) }
                    ?: run { DocumentsContract.deleteDocument(contentResolver, target); return false }
                true
            } catch (_: Exception) { false }
        }

        @JavascriptInterface
        fun createFolder(parentDocumentId: String, requestedName: String): Boolean {
            val tree = selectedTreeUri() ?: return false
            val parent = safeDocumentUri(tree, parentDocumentId) ?: return false
            val name = requestedName.replace(Regex("[^A-Za-z0-9._一-龥-]"), "_").take(80).ifBlank { "New folder" }
            return runCatching {
                DocumentsContract.createDocument(contentResolver, parent, DocumentsContract.Document.MIME_TYPE_DIR, name) != null
            }.getOrDefault(false)
        }

        private fun selectedTreeUri(): Uri? =
            getSharedPreferences("float_phone_access", MODE_PRIVATE)
                .getString("selected_tree_uri", null)?.let { runCatching { Uri.parse(it) }.getOrNull() }

        private fun safeDocumentUri(tree: Uri, documentId: String): Uri? {
            val rootId = DocumentsContract.getTreeDocumentId(tree)
            if (documentId != rootId && !documentId.startsWith("$rootId/")) return null
            return DocumentsContract.buildDocumentUriUsingTree(tree, documentId)
        }

        /** Basic device identity; no special permission is required. */
        @JavascriptInterface
        fun getDeviceInfo(): String = JSONObject()
            .put("brand", Build.BRAND ?: "")
            .put("manufacturer", Build.MANUFACTURER ?: "")
            .put("model", Build.MODEL ?: "")
            .put("device", Build.DEVICE ?: "")
            .put("androidVersion", Build.VERSION.RELEASE ?: "")
            .put("sdkInt", Build.VERSION.SDK_INT)
            .put("ok", true)
            .toString()

        /** List launchable apps only; does not inspect app-private data. */
        @JavascriptInterface
        fun getInstalledApps(): String {
            return runCatching {
                val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                val rows = packageManager.queryIntentActivities(intent, 0)
                    .mapNotNull { info ->
                        val packageName = info.activityInfo?.packageName ?: return@mapNotNull null
                        JSONObject()
                            .put("name", info.loadLabel(packageManager)?.toString() ?: packageName)
                            .put("packageName", packageName)
                    }
                    .distinctBy { it.optString("packageName") }
                    .sortedBy { it.optString("name").lowercase() }
                JSONObject().put("ok", true).put("apps", JSONArray(rows)).toString()
            }.getOrElse { JSONObject().put("ok", false).put("error", it.message ?: "query_failed").toString() }
        }

        /** Network metadata. SSID may be redacted by Android privacy controls. */
        @SuppressLint("MissingPermission")
        @JavascriptInterface
        fun getNetworkInfo(): String {
            return runCatching {
                val manager = getSystemService(Context.CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
                val network = manager.activeNetwork
                val caps = network?.let { manager.getNetworkCapabilities(it) }
                val links = network?.let { manager.getLinkProperties(it) }
                var wifiName = ""
                var wifiSignal = -1
                val isWifi = caps?.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) == true
                if (isWifi && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    // transportInfo is only available from Android 10; OEMs may still redact it.
                    val wifi = runCatching { caps?.transportInfo as? android.net.wifi.WifiInfo }.getOrNull()
                    wifiName = wifi?.ssid.orEmpty().removePrefix("\"").removeSuffix("\"")
                        .takeUnless { it.equals("<unknown ssid>", true) }.orEmpty()
                    wifiSignal = wifi?.rssi ?: -1
                }
                val ip = links?.linkAddresses
                    ?.firstOrNull { it.address is java.net.Inet4Address }
                    ?.address?.hostAddress.orEmpty()
                JSONObject().put("ok", true)
                    .put("transport", when {
                        isWifi -> "wifi"
                        caps?.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR) == true -> "cellular"
                        caps?.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET) == true -> "ethernet"
                        else -> "unknown"
                    })
                    .put("wifiName", wifiName)
                    .put("wifiSignalDbm", wifiSignal)
                    .put("ip", ip)
                    .put("ssidPermissionRequired", isWifi && wifiName.isBlank())
                    .toString()
            }.getOrElse {
                JSONObject().put("ok", false)
                    .put("error", it.message ?: "network_unavailable")
                    .toString()
            }
        }

        /** Current ringer/DND and media stream levels, normalized to 0..100. */
        @JavascriptInterface
        fun getSoundState(): String {
            val audio = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            val notification = getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
            fun level(stream: Int): Int {
                val max = audio.getStreamMaxVolume(stream).coerceAtLeast(1)
                return (audio.getStreamVolume(stream) * 100f / max).toInt()
            }
            return JSONObject()
                .put("ok", true)
                .put("mode", when (audio.ringerMode) {
                    AudioManager.RINGER_MODE_SILENT -> "silent"
                    AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
                    else -> "normal"
                })
                .put("dnd", notification.currentInterruptionFilter == android.app.NotificationManager.INTERRUPTION_FILTER_NONE)
                .put("dndPermission", if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) notification.isNotificationPolicyAccessGranted else true)
                .put("music", level(AudioManager.STREAM_MUSIC))
                .put("ring", level(AudioManager.STREAM_RING))
                .put("notification", level(AudioManager.STREAM_NOTIFICATION))
                .put("alarm", level(AudioManager.STREAM_ALARM))
                .toString()
        }

        /** Change only explicitly supplied sound fields. DND requires user-granted policy access. */
        @JavascriptInterface
        fun setSoundState(mode: String, dnd: String, stream: String, level: Int): String {
            val audio = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            val notification = getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
            var error = ""
            if (mode.isNotBlank()) {
                when (mode.lowercase()) {
                    "normal" -> audio.ringerMode = AudioManager.RINGER_MODE_NORMAL
                    "vibrate" -> audio.ringerMode = AudioManager.RINGER_MODE_VIBRATE
                    "silent" -> audio.ringerMode = AudioManager.RINGER_MODE_SILENT
                    else -> error = "invalid_mode"
                }
            }
            if (stream.isNotBlank() && level >= 0) {
                val target = when (stream.lowercase()) {
                    "music" -> AudioManager.STREAM_MUSIC
                    "ring" -> AudioManager.STREAM_RING
                    "notification" -> AudioManager.STREAM_NOTIFICATION
                    "alarm" -> AudioManager.STREAM_ALARM
                    else -> -1
                }
                if (target < 0) error = "invalid_stream"
                else {
                    val max = audio.getStreamMaxVolume(target)
                    audio.setStreamVolume(target, (level.coerceIn(0, 100) * max / 100f).toInt(), 0)
                }
            }
            if (dnd == "true" || dnd == "false") {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !notification.isNotificationPolicyAccessGranted) {
                    runOnUiThread {
                        runCatching { startActivity(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                    }
                    error = "dnd_permission_required"
                } else {
                    notification.setInterruptionFilter(
                        if (dnd == "true") android.app.NotificationManager.INTERRUPTION_FILTER_NONE
                        else android.app.NotificationManager.INTERRUPTION_FILTER_ALL
                    )
                }
            }
            return JSONObject().put("ok", error.isBlank()).put("error", error).put("state", JSONObject(getSoundState())).toString()
        }

        /** 查看无障碍服务是否已由用户在系统设置中开启。 */
        @JavascriptInterface
        fun isAccessibilityEnabled(): Boolean = FloatAccessibilityService.isEnabled(this@MainActivity)

        /** 只打开 Android 官方无障碍设置页，不会替用户开启权限。 */
        @JavascriptInterface
        fun openAccessibilitySettings() {
            runOnUiThread {
                startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
        }

        /** 读取当前可访问窗口的文本和控件语义，不读取密码字段。 */
        @JavascriptInterface
        fun getScreenSnapshot(): String = FloatAccessibilityService.instance?.snapshot()
            ?: """{"available":false,"reason":"accessibility_not_enabled"}"""

        /** 点击当前屏幕坐标，坐标以屏幕左上角为原点。 */
        @JavascriptInterface
        fun tap(x: Int, y: Int): Boolean = FloatAccessibilityService.instance?.tap(x, y) ?: false

        /** 在屏幕上执行滑动，durationMs 会被限制在 80 至 1500 毫秒。 */
        @JavascriptInterface
        fun swipe(x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Long): Boolean =
            FloatAccessibilityService.instance?.swipe(x1, y1, x2, y2, durationMs) ?: false

        /** 将文字输入到当前获得焦点的可编辑控件。 */
        @JavascriptInterface
        fun typeText(value: String): Boolean = FloatAccessibilityService.instance?.typeText(value.take(4000)) ?: false

        /** 执行 Android 全局返回、主页、最近任务、通知栏等系统动作。 */
        @JavascriptInterface
        fun globalAction(action: String): Boolean =
            FloatAccessibilityService.instance?.globalAction(action) ?: false

        /** 打开用户已安装的应用；只启动，不读取其私有数据。 */
        @JavascriptInterface
        fun launchApp(packageName: String): Boolean {
            if (!packageName.matches(Regex("[A-Za-z0-9_.]+"))) return false
            return runCatching {
                val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return false
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(launch)
                true
            }.getOrDefault(false)
        }

        @JavascriptInterface
        fun openAppSettings() {
            runCatching {
                startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
        }

        @SuppressLint("BatteryLife")
        @JavascriptInterface
        fun requestIgnoreBatteryOptimization() {
            runCatching {
                startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
        }
    }
}
