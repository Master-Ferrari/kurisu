package com.masterferrari.amadeus

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.util.concurrent.atomic.AtomicInteger

class MainActivity : AppCompatActivity() {

    companion object {

        private const val DEFAULT_HOST = "amadeus.master-ferrari.com"
        private const val APP_VERSION = "2.3.1"
        private const val DEFAULT_BG = "#130E20"
        private const val NOTIF_CHANNEL_ID = "amadeus_alerts"
    }

    private val APP_HOST by lazy { getPreferences(MODE_PRIVATE).getString("core", DEFAULT_HOST) ?: DEFAULT_HOST }
    private val APP_URL get() = "https://$APP_HOST/app/"

    override fun dispatchTouchEvent(event: android.view.MotionEvent): Boolean {
        if (event.actionMasked == android.view.MotionEvent.ACTION_POINTER_DOWN && event.pointerCount == 3) {
            val field = android.widget.EditText(this).apply { setText(APP_HOST) }
            android.app.AlertDialog.Builder(this).setTitle("домен доверенного сервера").setView(field)
                .setNegativeButton("отмена", null).setPositiveButton("открыть") { _, _ ->
                    val host = field.text.toString().trim().lowercase().removePrefix("https://").trimEnd('/')
                    if (android.util.Patterns.DOMAIN_NAME.matcher(host).matches() && host != APP_HOST) {
                        getPreferences(MODE_PRIVATE).edit().putString("core", host).apply()
                        recreate()
                    }
                }.show()
            return true
        }
        return super.dispatchTouchEvent(event)
    }

    private lateinit var rootLayout: FrameLayout
    private val pluginViews by lazy { PluginViews(this, rootLayout, "https://$APP_HOST") }
    private lateinit var webView: WebView
    private lateinit var offlineOverlay: LinearLayout
    private val showVpnHint = Runnable { offlineOverlay.visibility = View.VISIBLE }

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var lastMainFrameFailed = false
    @Volatile
    private var isActivityVisible = false
    private val notifIdSeq = AtomicInteger(1000)

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ -> }

    private val audioPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val req = pendingWebPermissionRequest
            pendingWebPermissionRequest = null
            if (req != null) {
                if (granted) req.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                else req.deny()
            }
        }

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = filePathCallback
            filePathCallback = null
            if (callback == null) return@registerForActivityResult

            if (result.resultCode != Activity.RESULT_OK || result.data == null) {
                callback.onReceiveValue(null)
                return@registerForActivityResult
            }

            val data = result.data!!
            val uris = mutableListOf<Uri>()
            val clipData = data.clipData
            if (clipData != null && clipData.itemCount > 0) {
                for (i in 0 until clipData.itemCount) {
                    clipData.getItemAt(i)?.uri?.let { uris.add(it) }
                }
            } else {
                data.data?.let { uris.add(it) }
            }
            callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
        }

    inner class AndroidBridge {
        @JavascriptInterface
        fun setThemeColors(bgHex: String?, isLight: Boolean) {
            runOnUiThread {
                applySystemBarColors(bgHex, isLight)
            }
        }

        @JavascriptInterface
        fun getAppVersion(): String = APP_VERSION

        @JavascriptInterface
        fun notify(title: String?, body: String?, force: Boolean) {
            if (!force && isActivityVisible) return
            runOnUiThread {
                postNativeNotification(title ?: "Amadeus", body ?: "")
            }
        }

        @JavascriptInterface
        fun requestNotificationPermission() {
            runOnUiThread {
                ensureNotificationPermission()
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)

        rootLayout = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor(DEFAULT_BG))
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor(DEFAULT_BG))
            overScrollMode = View.OVER_SCROLL_NEVER
            isHorizontalScrollBarEnabled = false
            isVerticalScrollBarEnabled = false
        }

        offlineOverlay = buildOfflineOverlay()

        rootLayout.addView(webView)
        rootLayout.addView(offlineOverlay)
        setContentView(rootLayout)

        // Apply system bars + IME (soft keyboard) insets so WebView resizes cleanly on Android 8–15+
        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { v, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()
            )
            v.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            WindowInsetsCompat.CONSUMED
        }

        applySystemBarColors(DEFAULT_BG, false)
        ensureNotificationChannel()
        ensureNotificationPermission()
        configureWebView(webView)
        setupBackHandler()

        webView.postDelayed(showVpnHint, 3000)
        if (savedInstanceState == null || savedInstanceState.getString("coreHost") != APP_HOST || webView.restoreState(savedInstanceState) == null) {
            webView.loadUrl(APP_URL)
        }
    }

    private fun buildOfflineOverlay(): LinearLayout {
        val container = LinearLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor(DEFAULT_BG))
            setPadding(64, 64, 64, 64)
            visibility = View.GONE
        }

        val hint = TextView(this).apply {
            text = "проверь vpn"
            setTextColor(Color.parseColor("#EEE2EE"))
            textSize = 14f
            typeface = Typeface.MONOSPACE
            gravity = Gravity.CENTER
        }

        val retryBtn = Button(this).apply {
            text = "(повторить)"
            isAllCaps = false
            setTextColor(Color.parseColor("#FF6B98"))
            setBackgroundColor(Color.TRANSPARENT)
            textSize = 14f
            typeface = Typeface.MONOSPACE
            setOnClickListener {
                lastMainFrameFailed = false
                offlineOverlay.visibility = View.GONE
                webView.removeCallbacks(showVpnHint)
                webView.postDelayed(showVpnHint, 3000)
                webView.loadUrl(APP_URL)
            }
        }

        container.addView(hint)
        container.addView(retryBtn)
        return container
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(wv: WebView) {
        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, true)

        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "$userAgentString AmadeusAndroid/$APP_VERSION"
        }

        wv.addJavascriptInterface(AndroidBridge(), "AmadeusAndroid")
        pluginViews.install(wv)

        wv.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                pluginViews.clear()
                lastMainFrameFailed = false
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: ""
                if (scheme == "https" && uri.port in listOf(-1, 443) && uri.host.equals(APP_HOST, ignoreCase = true)) {
                    return false
                }
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                    true
                } catch (_: Exception) {
                    false
                }
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                super.onPageCommitVisible(view, url)
                if (!lastMainFrameFailed && url == wv.url) {
                    wv.removeCallbacks(showVpnHint)
                    offlineOverlay.visibility = View.GONE
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                CookieManager.getInstance().flush()
                if (!lastMainFrameFailed && url == wv.url) {
                    wv.removeCallbacks(showVpnHint)
                    offlineOverlay.visibility = View.GONE
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    lastMainFrameFailed = true
                    wv.removeCallbacks(showVpnHint)
                    offlineOverlay.visibility = View.VISIBLE
                }
            }
        }

        wv.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val originHost = request.origin?.host ?: ""
                val wantsAudio = request.resources?.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE) == true
                if (!wantsAudio || !originHost.equals(APP_HOST, ignoreCase = true)) {
                    request.deny()
                    return
                }
                runOnUiThread {
                    val granted = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.RECORD_AUDIO
                    ) == PackageManager.PERMISSION_GRANTED
                    if (granted) {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                    } else {
                        pendingWebPermissionRequest?.deny()
                        pendingWebPermissionRequest = request
                        audioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                    }
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback

                val allowMultiple = fileChooserParams == null ||
                    fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                val mimeTypes = resolveChooserMimeTypes(fileChooserParams?.acceptTypes)
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
                    if (mimeTypes.size == 1) {
                        type = mimeTypes[0]
                    } else if (mimeTypes.size > 1) {
                        putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toTypedArray())
                    }
                }
                return try {
                    fileChooserLauncher.launch(Intent.createChooser(intent, "выбор файла"))
                    true
                } catch (_: Exception) {
                    this@MainActivity.filePathCallback?.onReceiveValue(null)
                    this@MainActivity.filePathCallback = null
                    false
                }
            }
        }

        wv.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            try {
                val filename = URLUtil.guessFileName(url, contentDisposition, mimeType)
                val req = DownloadManager.Request(Uri.parse(url)).apply {
                    if (!mimeType.isNullOrBlank()) setMimeType(mimeType)
                    val cookies = CookieManager.getInstance().getCookie(url)
                    if (!cookies.isNullOrBlank()) addRequestHeader("Cookie", cookies)
                    if (!userAgent.isNullOrBlank()) addRequestHeader("User-Agent", userAgent)
                    setTitle(filename)
                    setDescription("загрузка из Amadeus")
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename)
                }
                val dm = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
                dm.enqueue(req)
                Toast.makeText(this, "скачивание: $filename", Toast.LENGTH_SHORT).show()
            } catch (_: Exception) {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                } catch (_: Exception) {
                    Toast.makeText(this, "не удалось скачать файл", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun resolveChooserMimeTypes(rawAcceptTypes: Array<String>?): List<String> {
        if (rawAcceptTypes.isNullOrEmpty()) return emptyList()
        val tokens = rawAcceptTypes
            .flatMap { it.split(',') }
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
        if (tokens.isEmpty()) return emptyList()

        val mimeMap = MimeTypeMap.getSingleton()
        val resolved = LinkedHashSet<String>()
        for (token in tokens) {
            if (token == "*" || token == "*/*") return emptyList()
            if (token.startsWith(".")) {
                val ext = token.removePrefix(".")
                val mime = if (ext.isNotEmpty()) mimeMap.getMimeTypeFromExtension(ext) else null
                if (mime.isNullOrBlank() || mime == "*/*" || mime == "application/octet-stream") {
                    return emptyList()
                }
                resolved.add(mime)
            } else {
                val slash = token.indexOf('/')
                if (slash <= 0 || slash == token.lastIndex || token.indexOf('/', slash + 1) != -1 || token.any { it.isWhitespace() }) {
                    return emptyList()
                }
                if (token == "application/octet-stream") {
                    return emptyList()
                }
                resolved.add(token)
            }
        }
        return resolved.toList()
    }

    private fun setupBackHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (offlineOverlay.visibility == View.VISIBLE) {
                    moveTaskToBack(true)
                    return
                }
                webView.evaluateJavascript("window.__amadeusBack ? window.__amadeusBack() : false") { result ->
                    if (result == "true") return@evaluateJavascript
                    if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        moveTaskToBack(true)
                    }
                }
            }
        })
    }

    @Suppress("DEPRECATION")
    private fun applySystemBarColors(bgHex: String?, isLight: Boolean) {
        val color = try {
            Color.parseColor(bgHex?.trim()?.takeIf { it.startsWith("#") } ?: DEFAULT_BG)
        } catch (_: Exception) {
            Color.parseColor(DEFAULT_BG)
        }
        rootLayout.setBackgroundColor(color)
        webView.setBackgroundColor(color)
        window.statusBarColor = color
        window.navigationBarColor = color
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = isLight
        controller.isAppearanceLightNavigationBars = isLight
    }

    private fun ensureNotificationChannel() {
        val nm = getSystemService(NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val channel = NotificationChannel(
            NOTIF_CHANNEL_ID,
            "Уведомления Amadeus",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Ответы и вопросы Kurisu"
            enableVibration(true)
        }
        nm.createNotificationChannel(channel)
    }

    private fun ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            try {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            } catch (_: Exception) {}
        }
    }

    private fun postNativeNotification(title: String, body: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return
        }
        ensureNotificationChannel()
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pendingIntent = PendingIntent.getActivity(this, 0, openIntent, piFlags)
        val cleanTitle = title.trim().ifEmpty { "Amadeus" }.take(120)
        val cleanBody = body.trim().take(400)
        val notification = NotificationCompat.Builder(this, NOTIF_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_amadeus)
            .setColor(Color.parseColor("#FF6B98"))
            .setContentTitle(cleanTitle)
            .setContentText(cleanBody)
            .setStyle(NotificationCompat.BigTextStyle().bigText(cleanBody))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()
        try {
            NotificationManagerCompat.from(this).notify(notifIdSeq.incrementAndGet(), notification)
        } catch (_: SecurityException) {
        } catch (_: Exception) {}
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("coreHost", APP_HOST)
        webView.saveState(outState)
    }

    override fun onResume() {
        super.onResume()
        isActivityVisible = true
        try {
            NotificationManagerCompat.from(this).cancelAll()
        } catch (_: Exception) {}
    }

    override fun onPause() {
        isActivityVisible = false
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onDestroy() {
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        webView.removeCallbacks(showVpnHint)
        pluginViews.clear()
        webView.destroy()
        super.onDestroy()
    }
}
