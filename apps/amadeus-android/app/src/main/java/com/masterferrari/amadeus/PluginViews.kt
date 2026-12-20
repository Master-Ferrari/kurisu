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
    private data class Page(val view: WebView, val dialog: Dialog?)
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

    private fun allowed(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase() ?: return false
        val host = uri.host
        if (host.isNullOrEmpty() || uri.userInfo != null) return false
        if (scheme == "https") return true
        if (scheme == "http") return MainActivity.isPrivateOrLocalHost(host)
        return false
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
        if (create || op == "navigate") require(address.length <= 16384 && allowed(Uri.parse(address)))
        if (create) {
            require(pages.size < 12 && key !in pages)
            val dialog = if (op == "window") Dialog(activity) else null
            val view = WebView(activity)
            pages[key] = Page(view, dialog)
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
                    override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest) =
                        r.isForMainFrame && !allowed(r.url)

                    override fun shouldInterceptRequest(
                        v: WebView?,
                        r: WebResourceRequest?
                    ): WebResourceResponse? {
                        val uri = r?.url
                        if (uri?.scheme.equals("http", ignoreCase = true) && !MainActivity.isPrivateOrLocalHost(uri?.host)) {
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
            "navigate" -> view.loadUrl(address)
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
