package com.masterferrari.amadeus

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.net.Uri
import android.view.View
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import kotlin.math.roundToInt

internal class PluginViews(private val activity: Activity, private val root: FrameLayout, private val origin: String) {
    private class Page(
        val view: WebView,
        val dialog: Dialog?,
        @Volatile var allowPrivateTargets: Boolean
    )

    private val pages = mutableMapOf<String, Page>()
    private val prefix = "amadeus-guest-"

    fun install(host: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        val store = ProfileStore.getInstance()
        store.allProfileNames.filter { it.startsWith(prefix) }.forEach {
            runCatching { store.deleteProfile(it) }
        }
        WebViewCompat.addWebMessageListener(host, "AmadeusViews",
            setOf(origin)) { _, message, _, mainFrame, reply ->
            if (!mainFrame) return@addWebMessageListener
            val request = runCatching { JSONObject(message.data ?: "") }.getOrNull()
                ?: return@addWebMessageListener
            val result = JSONObject().put("seq", request.optInt("seq"))
            runCatching { invoke(request) }.onFailure {
                result.put("error", "не удалось выполнить команду окна")
            }
            reply.postMessage(result.toString())
        }
    }

    private fun classifyInitialAddress(address: String): MainActivity.WebHostKind {
        if (address.isEmpty() || address.length > 16384 ||
            address.any { it.code <= 0x1f || it.code == 0x7f || it == '\\' }) {
            return MainActivity.WebHostKind.BLOCKED
        }
        val uri = runCatching { Uri.parse(address) }.getOrNull() ?: return MainActivity.WebHostKind.BLOCKED
        val scheme = uri.scheme?.lowercase() ?: return MainActivity.WebHostKind.BLOCKED
        return when (val kind = MainActivity.classifyWebUri(uri)) {
            MainActivity.WebHostKind.BLOCKED -> MainActivity.WebHostKind.BLOCKED
            MainActivity.WebHostKind.PRIVATE -> kind
            MainActivity.WebHostKind.PUBLIC ->
                if (scheme == "https") kind else MainActivity.WebHostKind.BLOCKED
        }
    }

    private fun allowedForPage(uri: Uri?, allowPrivateTargets: Boolean): Boolean {
        val scheme = uri?.scheme?.lowercase() ?: return false
        return when (MainActivity.classifyWebUri(uri)) {
            MainActivity.WebHostKind.BLOCKED -> false
            MainActivity.WebHostKind.PRIVATE -> allowPrivateTargets
            MainActivity.WebHostKind.PUBLIC -> scheme == "https"
        }
    }

    private fun close(key: String) {
        val page = pages.remove(key) ?: return
        page.dialog?.setOnDismissListener(null)
        page.dialog?.dismiss()
        (page.view.parent as? ViewGroup)?.removeView(page.view)
        page.view.stopLoading()
        page.view.destroy()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            runCatching { ProfileStore.getInstance().deleteProfile(prefix + key) }
        }
    }

    fun clear() = pages.keys.toList().forEach { close(it) }

    @SuppressLint("SetJavaScriptEnabled")
    private fun invoke(request: JSONObject) {
        val key = request.getString("token")
        require(key.matches(Regex("[a-f0-9]{48}")))
        val op = request.getString("op")
        val address = request.optString("url")
        if (op == "destroy") return close(key)
        val create = op == "window" || op == "embedded"
        var initialKind = MainActivity.WebHostKind.BLOCKED
        if (create || op == "navigate") {
            initialKind = classifyInitialAddress(address)
            require(initialKind != MainActivity.WebHostKind.BLOCKED)
        }
        if (create) {
            require(pages.size < 12 && key !in pages)
            val dialog = if (op == "window") Dialog(activity) else null
            val view = WebView(activity)
            val page = Page(
                view = view,
                dialog = dialog,
                allowPrivateTargets = initialKind == MainActivity.WebHostKind.PRIVATE
            )
            pages[key] = page
            try {
                WebViewCompat.setProfile(view, prefix + key)
                view.settings.apply {
                    allowFileAccess = false
                    allowContentAccess = false
                    javaScriptEnabled = true
                    domStorageEnabled = true
                    javaScriptCanOpenWindowsAutomatically = false
                    mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                }
                view.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean =
                        !allowedForPage(r.url, page.allowPrivateTargets)

                    override fun shouldInterceptRequest(
                        v: WebView?,
                        r: WebResourceRequest?
                    ): WebResourceResponse? {
                        val uri = r?.url
                        if (!allowedForPage(uri, page.allowPrivateTargets)) {
                            return MainActivity.blockedCleartextResponse()
                        }
                        return super.shouldInterceptRequest(v, r)
                    }
                }
                if (dialog == null) {
                    view.visibility = View.INVISIBLE
                    root.addView(view, 1, FrameLayout.LayoutParams(1, 1))
                } else {
                    val column = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
                    column.addView(Button(activity).apply {
                        text = "закрыть"
                        isAllCaps = false
                        setOnClickListener { close(key) }
                    })
                    column.addView(view, LinearLayout.LayoutParams(-1, 0, 1f))
                    dialog.setContentView(column)
                    dialog.setOnDismissListener { close(key) }
                    dialog.show()
                    dialog.window?.setLayout(-1, -1)
                }
                view.loadUrl(address)
            } catch (e: Exception) {
                close(key)
                throw e
            }
            return
        }
        val page = pages.getValue(key)
        val view = page.view
        when (op) {
            "navigate" -> {
                page.allowPrivateTargets = initialKind == MainActivity.WebHostKind.PRIVATE
                view.loadUrl(address)
            }
            "back" -> if (view.canGoBack()) view.goBack()
            "forward" -> if (view.canGoForward()) view.goForward()
            "reload" -> view.reload()
            "hide" -> if (page.dialog != null) page.dialog.hide() else view.visibility = View.INVISIBLE
            "show" -> if (page.dialog != null) page.dialog.show() else view.visibility = View.VISIBLE
            "bounds" -> {
                require(page.dialog == null)
                fun px(name: String, min: Int = 0): Int {
                    val n = request.getInt(name)
                    require(n in min..65536)
                    return (n * root.resources.displayMetrics.density).roundToInt()
                }
                view.layoutParams = FrameLayout.LayoutParams(px("width", 1), px("height", 1)).apply {
                    leftMargin = px("x")
                    topMargin = px("y")
                }
            }
            else -> error("unknown operation")
        }
    }
}
