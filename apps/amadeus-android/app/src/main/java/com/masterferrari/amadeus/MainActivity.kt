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
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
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
import java.io.ByteArrayInputStream
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicInteger

class MainActivity : AppCompatActivity() {

    companion object {

        private const val DEFAULT_ORIGIN = "https://amadeus.master-ferrari.com"
        private const val APP_VERSION = "2.5.1"
        private const val DEFAULT_BG = "#130E20"
        private const val NOTIF_CHANNEL_ID = "amadeus_alerts"

        private val DOMAIN_RE = Regex(
            "^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+([a-z]{2,63}|xn--[a-z0-9-]{2,59})$"
        )
        private val SINGLE_LABEL_HOST_RE = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
        private val LOCAL_SUFFIX_RE = Regex("\\.(?:local|lan|home\\.arpa|internal|localhost)$")
        private val IPV4_RE = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")
        private val DIGITS_ONLY_RE = Regex("^\\d+$")
        private val HEX_ONLY_RE = Regex("^0x[0-9a-f]+$")
        private val SCHEME_PREFIX_RE = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://")
        private val HEX_GROUP_RE = Regex("^[0-9a-f]{1,4}$")
        private val INVITE_TOKEN_RE = Regex("^inv_[A-Za-z0-9_-]{20,80}$")

        private fun stripBrackets(host: String): String =
            if (host.startsWith("[") && host.endsWith("]") && host.length > 2) {
                host.substring(1, host.length - 1)
            } else {
                host
            }

        private fun parseIPv4Octets(host: String): IntArray? {
            val m = IPV4_RE.matchEntire(host) ?: return null
            val out = IntArray(4)
            for (i in 0..3) {
                val part = m.groupValues[i + 1]
                if (part.length > 1 && part.startsWith('0')) return null
                val n = part.toIntOrNull() ?: return null
                if (n !in 0..255) return null
                out[i] = n
            }
            return out
        }

        private fun isPrivateIPv4Octets(a: Int, b: Int, c: Int, d: Int): Boolean {
            if (a !in 0..255 || b !in 0..255 || c !in 0..255 || d !in 0..255) return false
            if (a == 127) return true // 127.0.0.0/8 loopback
            if (a == 10) return true // 10.0.0.0/8 RFC1918
            if (a == 172 && b in 16..31) return true // 172.16.0.0/12 RFC1918
            if (a == 192 && b == 168) return true // 192.168.0.0/16 RFC1918
            if (a == 0 || (a == 169 && b == 254) || a >= 224) return false
            if (a == 100 && b in 64..127) return true // 100.64.0.0/10 CGNAT / Tailscale
            return false
        }

        private fun parseIPv6Bytes(addr: String): ByteArray? {
            if (!addr.contains(':') || addr.any { it !in "0123456789abcdef:." }) return null
            val dblIndex = addr.indexOf("::")
            if (dblIndex != -1 && addr.indexOf("::", dblIndex + 2) != -1) return null

            fun parseGroups(segment: String, allowIPv4Tail: Boolean): List<Int>? {
                if (segment.isEmpty()) return emptyList()
                val parts = segment.split(':')
                val out = mutableListOf<Int>()
                for ((idx, part) in parts.withIndex()) {
                    if (part.isEmpty()) return null
                    if (part.contains('.')) {
                        if (!allowIPv4Tail || idx != parts.lastIndex) return null
                        val v4 = parseIPv4Octets(part) ?: return null
                        out.add((v4[0] shl 8) or v4[1])
                        out.add((v4[2] shl 8) or v4[3])
                    } else {
                        if (!HEX_GROUP_RE.matches(part)) return null
                        out.add(part.toInt(16))
                    }
                }
                return out
            }

            val words: List<Int> = if (dblIndex != -1) {
                val left = parseGroups(addr.substring(0, dblIndex), false) ?: return null
                val right = parseGroups(addr.substring(dblIndex + 2), true) ?: return null
                val missing = 8 - (left.size + right.size)
                if (missing < 1) return null
                buildList(8) {
                    addAll(left)
                    repeat(missing) { add(0) }
                    addAll(right)
                }
            } else {
                val groups = parseGroups(addr, true) ?: return null
                if (groups.size != 8) return null
                groups
            }

            val bytes = ByteArray(16)
            for (i in 0..7) {
                bytes[i * 2] = ((words[i] ushr 8) and 0xff).toByte()
                bytes[i * 2 + 1] = (words[i] and 0xff).toByte()
            }
            return bytes
        }

        internal fun isPrivateOrLocalHost(rawHost: String?): Boolean {
            val h = stripBrackets(rawHost?.trim()?.lowercase() ?: return false)
            if (h.isEmpty() || h.any { it.isWhitespace() || it in "/?#@\\" }) return false
            if (h == "localhost") return true

            val v4 = parseIPv4Octets(h)
            if (v4 != null) {
                return isPrivateIPv4Octets(v4[0], v4[1], v4[2], v4[3])
            }

            if (h.contains(':')) {
                val b = parseIPv6Bytes(h) ?: return false
                // IPv4-mapped IPv6 ::ffff:a.b.c.d
                val isMapped = (0..9).all { b[it].toInt() == 0 } &&
                    (b[10].toInt() and 0xff) == 0xff &&
                    (b[11].toInt() and 0xff) == 0xff
                if (isMapped) {
                    return isPrivateIPv4Octets(
                        b[12].toInt() and 0xff,
                        b[13].toInt() and 0xff,
                        b[14].toInt() and 0xff,
                        b[15].toInt() and 0xff
                    )
                }
                // ::1 loopback
                if ((0..14).all { b[it].toInt() == 0 } && (b[15].toInt() and 0xff) == 1) return true
                val b0 = b[0].toInt() and 0xff
                val b1 = b[1].toInt() and 0xff
                // fc00::/7 ULA
                if (isAwsIMDSv6(b)) return false
                if ((b0 and 0xfe) == 0xfc) return true
                // fe80::/10 link-local
                if (b0 == 0xfe && (b1 and 0xc0) == 0x80) return false
                return false
            }

            if (LOCAL_SUFFIX_RE.containsMatchIn(h)) {
                return h.split('.').all { SINGLE_LABEL_HOST_RE.matches(it) }
            }

            if (!h.contains('.') && SINGLE_LABEL_HOST_RE.matches(h) &&
                !DIGITS_ONLY_RE.matches(h) && !HEX_ONLY_RE.matches(h)) {
                return true
            }

            return false
        }

        private fun formatCanonicalIPv6(bytes: ByteArray): String {
            val words = IntArray(8) { i ->
                ((bytes[i * 2].toInt() and 0xff) shl 8) or (bytes[i * 2 + 1].toInt() and 0xff)
            }
            val isMapped = (0..4).all { words[it] == 0 } && words[5] == 0xffff
            if (isMapped) {
                val a = bytes[12].toInt() and 0xff
                val b = bytes[13].toInt() and 0xff
                val c = bytes[14].toInt() and 0xff
                val d = bytes[15].toInt() and 0xff
                return "::ffff:$a.$b.$c.$d"
            }
            var bestStart = -1
            var bestLen = 0
            var curStart = -1
            for (i in 0..7) {
                if (words[i] == 0) {
                    if (curStart == -1) curStart = i
                } else if (curStart != -1) {
                    val len = i - curStart
                    if (len > bestLen) {
                        bestStart = curStart
                        bestLen = len
                    }
                    curStart = -1
                }
            }
            if (curStart != -1) {
                val len = 8 - curStart
                if (len > bestLen) {
                    bestStart = curStart
                    bestLen = len
                }
            }
            if (bestLen < 2) {
                return words.joinToString(":") { it.toString(16) }
            }
            val sb = StringBuilder()
            for (i in 0 until bestStart) {
                if (i > 0) sb.append(':')
                sb.append(words[i].toString(16))
            }
            sb.append("::")
            for (i in (bestStart + bestLen) until 8) {
                if (i > bestStart + bestLen) sb.append(':')
                sb.append(words[i].toString(16))
            }
            return sb.toString()
        }

        private fun canonicalizeHost(host: String): String =
            if (host.contains(':')) parseIPv6Bytes(host)?.let(::formatCanonicalIPv6) ?: host else host

        private fun isValidCoreHost(host: String): Boolean {
            if (host.isEmpty() || host.length > 253 || host.any { it.isWhitespace() || it in "/?#@\\" }) {
                return false
            }
            val v4 = parseIPv4Octets(host)
            if (v4 != null) {
                return !isBlockedIPv4Octets(v4[0], v4[1])
            }
            if (host.contains(':')) {
                val b = parseIPv6Bytes(host) ?: return false
                val allZero = b.all { it.toInt() == 0 }
                val mappedZero = (0..9).all { b[it].toInt() == 0 } &&
                    (b[10].toInt() and 0xff) == 0xff &&
                    (b[11].toInt() and 0xff) == 0xff &&
                    (12..15).all { b[it].toInt() == 0 }
                return !allZero && !mappedZero
            }
            if (isPrivateOrLocalHost(host)) return true
            return DOMAIN_RE.matches(host)
        }

        private fun parseAuthority(authority: String, allowBareIPv6: Boolean): Pair<String, Int>? {
            if (authority.isEmpty() || authority.any { it.isWhitespace() || it in "/?#@\\" }) {
                return null
            }
            if (authority.startsWith("[")) {
                val close = authority.indexOf(']')
                if (close <= 1) return null
                val host = authority.substring(1, close).lowercase()
                if (!host.contains(':') || parseIPv6Bytes(host) == null) return null
                val rest = authority.substring(close + 1)
                if (rest.isEmpty()) return host to -1
                if (!rest.startsWith(":")) return null
                val portStr = rest.substring(1)
                val port = portStr.toIntOrNull() ?: return null
                if (port !in 1..65535 || port.toString() != portStr) return null
                return host to port
            }
            if (authority.contains('[') || authority.contains(']')) return null
            val firstColon = authority.indexOf(':')
            if (firstColon == -1) {
                return authority.lowercase() to -1
            }
            val lastColon = authority.lastIndexOf(':')
            if (firstColon != lastColon) {
                if (!allowBareIPv6) return null
                val host = authority.lowercase()
                if (parseIPv6Bytes(host) == null) return null
                return host to -1
            }
            val host = authority.substring(0, firstColon).lowercase()
            val portStr = authority.substring(firstColon + 1)
            val port = portStr.toIntOrNull() ?: return null
            if (port !in 1..65535 || port.toString() != portStr) return null
            return host to port
        }

        private fun parseCoreOriginWithError(raw: String?): Pair<String?, String?> {
            val text = raw?.trim() ?: return null to "некорректный адрес сервера"
            if (text.isEmpty() || text.any { it.isWhitespace() || it in "?#@\\" }) {
                return null to "некорректный адрес сервера"
            }

            val explicitScheme: String?
            val remainder: String
            val schemeMatch = SCHEME_PREFIX_RE.find(text)
            if (schemeMatch != null) {
                explicitScheme = schemeMatch.value.removeSuffix("://").lowercase()
                if (explicitScheme != "https" && explicitScheme != "http") {
                    return null to "некорректный адрес сервера"
                }
                remainder = text.substring(schemeMatch.value.length)
            } else {
                if (text.contains("://")) return null to "некорректный адрес сервера"
                explicitScheme = null
                remainder = text
            }

            val authority = if (remainder.endsWith("/")) remainder.dropLast(1) else remainder
            if (authority.isEmpty() || authority.contains('/')) {
                return null to "некорректный адрес сервера"
            }

            val (rawHost, parsedPort) = parseAuthority(authority, allowBareIPv6 = explicitScheme == null)
                ?: return null to "некорректный адрес сервера"
            if (!isValidCoreHost(rawHost)) return null to "некорректный адрес сервера"

            val host = canonicalizeHost(rawHost)
            val scheme = explicitScheme ?: if (isPrivateOrLocalHost(host)) "http" else "https"
            if (scheme == "http" && !isPrivateOrLocalHost(host)) {
                return null to "http:// разрешён только для локальной сети"
            }

            val port = when {
                parsedPort == -1 -> -1
                scheme == "https" && parsedPort == 443 -> -1
                scheme == "http" && parsedPort == 80 -> -1
                else -> parsedPort
            }
            val hostPart = if (host.contains(':')) "[$host]" else host
            val portPart = if (port > 0) ":$port" else ""
            return "$scheme://$hostPart$portPart" to null
        }

        internal enum class WebHostKind { BLOCKED, PUBLIC, PRIVATE }

        private val WEB_TLD_RE = Regex("^([a-z]{2,63}|xn--[a-z0-9-]{2,59})$")

        private fun isBlockedIPv4Octets(a: Int, b: Int): Boolean =
            a == 0 || (a == 169 && b == 254) || a >= 224

        private fun isAwsIMDSv6(b: ByteArray): Boolean =
            b.size == 16 &&
                (b[0].toInt() and 0xff) == 0xfd &&
                (b[1].toInt() and 0xff) == 0x00 &&
                (b[2].toInt() and 0xff) == 0x0e &&
                (b[3].toInt() and 0xff) == 0xc2 &&
                (4..13).all { b[it].toInt() == 0 } &&
                (b[14].toInt() and 0xff) == 0x02 &&
                (b[15].toInt() and 0xff) == 0x54

        internal fun classifyWebHost(rawHost: String?): WebHostKind {
            val raw = rawHost ?: return WebHostKind.BLOCKED
            if (raw.isEmpty() || raw.any { it.code <= 0x20 || it.code >= 0x7f || it in "/?#@\\%" }) {
                return WebHostKind.BLOCKED
            }
            var h = raw.lowercase()
            if (h.startsWith("[")) {
                if (!h.endsWith("]") || h.length <= 2) return WebHostKind.BLOCKED
                h = h.substring(1, h.length - 1)
                if (!h.contains(':')) return WebHostKind.BLOCKED
            }
            if (h.isEmpty() || h.contains('[') || h.contains(']')) return WebHostKind.BLOCKED

            if (h.contains(':')) {
                val b = parseIPv6Bytes(h) ?: return WebHostKind.BLOCKED
                if (b.all { it.toInt() == 0 }) return WebHostKind.BLOCKED
                if ((0..14).all { b[it].toInt() == 0 } && (b[15].toInt() and 0xff) == 1) {
                    return WebHostKind.PRIVATE
                }
                fun classifyV4Tail(): WebHostKind {
                    val a = b[12].toInt() and 0xff
                    val o1 = b[13].toInt() and 0xff
                    val o2 = b[14].toInt() and 0xff
                    val o3 = b[15].toInt() and 0xff
                    if (isBlockedIPv4Octets(a, o1)) return WebHostKind.BLOCKED
                    return if (isPrivateIPv4Octets(a, o1, o2, o3)) WebHostKind.PRIVATE else WebHostKind.PUBLIC
                }
                val isMapped = (0..9).all { b[it].toInt() == 0 } &&
                    (b[10].toInt() and 0xff) == 0xff &&
                    (b[11].toInt() and 0xff) == 0xff
                if (isMapped) return classifyV4Tail()
                if ((0..11).all { b[it].toInt() == 0 }) return WebHostKind.BLOCKED
                val isTranslated = (0..7).all { b[it].toInt() == 0 } &&
                    (b[8].toInt() and 0xff) == 0xff &&
                    (b[9].toInt() and 0xff) == 0xff &&
                    b[10].toInt() == 0 && b[11].toInt() == 0
                if (isTranslated) return classifyV4Tail()
                val isNat64 = b[0].toInt() == 0 &&
                    (b[1].toInt() and 0xff) == 0x64 &&
                    (b[2].toInt() and 0xff) == 0xff &&
                    (b[3].toInt() and 0xff) == 0x9b &&
                    (4..11).all { b[it].toInt() == 0 }
                if (isNat64) return classifyV4Tail()

                val b0 = b[0].toInt() and 0xff
                val b1 = b[1].toInt() and 0xff
                if (b0 == 0xfe && (b1 and 0xc0) == 0x80) return WebHostKind.BLOCKED
                if (isAwsIMDSv6(b)) return WebHostKind.BLOCKED
                if (b0 == 0xff) return WebHostKind.BLOCKED
                if ((b0 and 0xfe) == 0xfc) return WebHostKind.PRIVATE
                return WebHostKind.PUBLIC
            }

            if (h.length > 253) return WebHostKind.BLOCKED
            val v4 = parseIPv4Octets(h)
            if (v4 != null) {
                if (isBlockedIPv4Octets(v4[0], v4[1])) return WebHostKind.BLOCKED
                return if (isPrivateIPv4Octets(v4[0], v4[1], v4[2], v4[3])) WebHostKind.PRIVATE else WebHostKind.PUBLIC
            }

            if (h.endsWith('.')) {
                h = h.dropLast(1)
                if (h.isEmpty() || h.endsWith('.') || parseIPv4Octets(h) != null) {
                    return WebHostKind.BLOCKED
                }
            }

            val labels = h.split('.')
            if (labels.any { !SINGLE_LABEL_HOST_RE.matches(it) }) return WebHostKind.BLOCKED
            if (labels.size == 1) {
                if (DIGITS_ONLY_RE.matches(h) || HEX_ONLY_RE.matches(h)) return WebHostKind.BLOCKED
                return WebHostKind.PRIVATE
            }
            val tld = labels.last()
            if (DIGITS_ONLY_RE.matches(tld) || HEX_ONLY_RE.matches(tld) || !WEB_TLD_RE.matches(tld)) {
                return WebHostKind.BLOCKED
            }
            if (LOCAL_SUFFIX_RE.containsMatchIn(h)) return WebHostKind.PRIVATE
            return WebHostKind.PUBLIC
        }

        internal fun classifyWebUri(uri: Uri?): WebHostKind {
            if (uri == null || !uri.isHierarchical || uri.isRelative || uri.userInfo != null) {
                return WebHostKind.BLOCKED
            }
            val raw = uri.toString()
            if (raw.isEmpty() || raw.length > 16384 || raw.any { it.code <= 0x1f || it.code == 0x7f || it == '\\' }) {
                return WebHostKind.BLOCKED
            }
            val scheme = uri.scheme?.lowercase() ?: return WebHostKind.BLOCKED
            if (scheme != "https" && scheme != "http") return WebHostKind.BLOCKED
            val authority = uri.encodedAuthority ?: return WebHostKind.BLOCKED
            if (authority.isEmpty() || authority.contains('@') || authority.contains('\\')) {
                return WebHostKind.BLOCKED
            }
            val (parsedHost, _) = parseAuthority(authority, allowBareIPv6 = false)
                ?: return WebHostKind.BLOCKED
            return classifyWebHost(parsedHost)
        }

        internal fun normalizeCoreOrigin(raw: String?): String? = parseCoreOriginWithError(raw).first

        internal fun parseCoreInputWithError(raw: String?): Triple<String?, String?, String?> {
            val text = raw?.trim() ?: return Triple(null, null, "некорректный адрес сервера")
            if (text.isEmpty() || text.any { it.isWhitespace() || it in "?@\\" }) {
                return Triple(null, null, "некорректный адрес сервера")
            }

            val hashIdx = text.indexOf('#')
            val basePart: String
            val inviteToken: String?
            if (hashIdx >= 0) {
                basePart = text.substring(0, hashIdx)
                val frag = text.substring(hashIdx + 1)
                if (frag.isEmpty()) {
                    inviteToken = null
                } else if (INVITE_TOKEN_RE.matches(frag)) {
                    inviteToken = frag
                } else {
                    return Triple(null, null, "некорректная ссылка-приглашение")
                }
            } else {
                basePart = text
                inviteToken = null
            }

            if (basePart.isEmpty()) {
                return Triple(null, null, "некорректный адрес сервера")
            }

            val schemeMatch = SCHEME_PREFIX_RE.find(basePart)
            val schemePrefix: String
            val remainder: String
            if (schemeMatch != null) {
                schemePrefix = schemeMatch.value
                remainder = basePart.substring(schemePrefix.length)
            } else {
                if (basePart.contains("://")) {
                    return Triple(null, null, "некорректный адрес сервера")
                }
                schemePrefix = ""
                remainder = basePart
            }

            val slashIdx = remainder.indexOf('/')
            val authority: String
            if (slashIdx >= 0) {
                authority = remainder.substring(0, slashIdx)
                val pathPart = remainder.substring(slashIdx)
                if (pathPart != "/" && pathPart != "/app" && pathPart != "/app/") {
                    return Triple(null, null, "некорректный адрес сервера")
                }
            } else {
                authority = remainder
            }

            if (authority.isEmpty()) {
                return Triple(null, null, "некорректный адрес сервера")
            }

            val (origin, errMsg) = parseCoreOriginWithError(schemePrefix + authority)
            if (origin == null) {
                return Triple(null, null, errMsg ?: "некорректный адрес сервера")
            }
            return Triple(origin, inviteToken, null)
        }

        private fun effectivePort(scheme: String, port: Int): Int =
            if (port > 0) port else if (scheme == "https") 443 else if (scheme == "http") 80 else -1

        internal fun isSameCoreOrigin(uri: Uri?, coreOrigin: String): Boolean {
            if (uri == null || uri.userInfo != null) return false
            val scheme = uri.scheme?.lowercase() ?: return false
            if (scheme != "https" && scheme != "http") return false
            val host = canonicalizeHost(stripBrackets(uri.host?.lowercase() ?: return false))
            val port = effectivePort(scheme, uri.port)

            val coreSchemeEnd = coreOrigin.indexOf("://")
            if (coreSchemeEnd <= 0) return false
            val coreScheme = coreOrigin.substring(0, coreSchemeEnd).lowercase()
            val (coreRawHost, coreParsedPort) = parseAuthority(
                coreOrigin.substring(coreSchemeEnd + 3),
                allowBareIPv6 = false
            ) ?: return false
            val coreHost = canonicalizeHost(coreRawHost)
            val corePort = effectivePort(coreScheme, coreParsedPort)

            return scheme == coreScheme && host == coreHost && port == corePort
        }

        internal fun blockedCleartextResponse(): WebResourceResponse =
            WebResourceResponse(
                "text/plain",
                "utf-8",
                403,
                "Blocked",
                emptyMap(),
                ByteArrayInputStream(ByteArray(0))
            )
    }

    private val APP_ORIGIN by lazy {
        normalizeCoreOrigin(getPreferences(MODE_PRIVATE).getString("core", DEFAULT_ORIGIN))
            ?: DEFAULT_ORIGIN
    }
    private val APP_URL get() = "$APP_ORIGIN/app/"
    private var activeEntryUrl: String = ""

    private fun showCorePickerDialog() {
        val field = android.widget.EditText(this).apply {
            setText(APP_ORIGIN)
            hint = "https://... или ссылка #inv_..."
            isSingleLine = true
            typeface = Typeface.MONOSPACE
        }
        android.app.AlertDialog.Builder(this)
            .setTitle("адрес сервера или приглашение")
            .setView(field)
            .setNegativeButton("отмена", null)
            .setPositiveButton("открыть") { _, _ ->
                val raw = field.text.toString().trim()
                val (origin, inviteToken, errMsg) = parseCoreInputWithError(raw)
                if (origin == null) {
                    Toast.makeText(this, errMsg ?: "некорректный адрес сервера", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                if (origin != APP_ORIGIN) {
                    getPreferences(MODE_PRIVATE).edit()
                        .putString("core", origin)
                        .putString("pending_invite", inviteToken ?: "")
                        .apply()
                    recreate()
                } else if (!inviteToken.isNullOrEmpty()) {
                    val targetUrl = "$APP_ORIGIN/app/#$inviteToken"
                    activeEntryUrl = targetUrl
                    val wasOffline = lastMainFrameFailed || offlineOverlay.visibility == View.VISIBLE || webView.url.isNullOrEmpty()
                    lastMainFrameFailed = false
                    offlineOverlay.visibility = View.GONE
                    webView.removeCallbacks(showVpnHint)
                    if (wasOffline) {
                        webView.postDelayed(showVpnHint, 3000)
                    }
                    webView.loadUrl(targetUrl)
                }
            }
            .show()
    }

    override fun dispatchTouchEvent(event: android.view.MotionEvent): Boolean {
        if (event.actionMasked == android.view.MotionEvent.ACTION_POINTER_DOWN && event.pointerCount == 3) {
            showCorePickerDialog()
            return true
        }
        return super.dispatchTouchEvent(event)
    }

    private lateinit var rootLayout: FrameLayout
    private val pluginViews by lazy { PluginViews(this, rootLayout, APP_ORIGIN) }
    private lateinit var webView: WebView
    private lateinit var offlineOverlay: LinearLayout
    private val showVpnHint = Runnable { offlineOverlay.visibility = View.VISIBLE }

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var lastMainFrameFailed = false
    @Volatile
    private var isActivityVisible = false
    @Volatile
    private var webViewUserAgent: String = "AmadeusAndroid/$APP_VERSION"
    private val notifIdSeq = AtomicInteger(1000)
    private val alertNotifIds = CopyOnWriteArraySet<Int>()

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

        @JavascriptInterface
        fun downloadUrl(url: String?, filename: String?): Int {
            runOnUiThread {
                ensureNotificationPermission()
            }
            return FileDownloadManager.enqueueUrlDownload(
                context = this@MainActivity,
                coreOrigin = APP_ORIGIN,
                rawUrl = url ?: "",
                suggestedFilename = filename,
                userAgent = webViewUserAgent,
                contentDisposition = null,
                mimeType = null
            )
        }

        @JavascriptInterface
        fun beginBlobDownload(filename: String?, mimeType: String?, totalBytes: Double): Int {
            runOnUiThread {
                ensureNotificationPermission()
            }
            val total = if (totalBytes.isFinite() && totalBytes > 0.0) totalBytes.toLong() else -1L
            return FileDownloadManager.beginBlobDownload(
                context = this@MainActivity,
                suggestedFilename = filename,
                mimeType = mimeType,
                totalBytes = total
            )
        }

        @JavascriptInterface
        fun writeBlobChunk(id: Int, base64Chunk: String?): Boolean {
            return FileDownloadManager.writeBlobChunk(id, base64Chunk ?: "")
        }

        @JavascriptInterface
        fun finishBlobDownload(id: Int): Boolean {
            return FileDownloadManager.finishBlobDownload(id)
        }

        @JavascriptInterface
        fun abortBlobDownload(id: Int, reason: String?) {
            FileDownloadManager.abortBlobDownload(id, reason)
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
        FileDownloadManager.init(this)
        FileDownloadManager.setEventListener { ev ->
            runOnUiThread {
                if (!isFinishing && !isDestroyed) {
                    webView.evaluateJavascript(
                        "window.__amadeusDownloadEvent && window.__amadeusDownloadEvent($ev)",
                        null
                    )
                }
            }
        }
        ensureNotificationPermission()
        ServiceWorkerController.getInstance().setServiceWorkerClient(object : ServiceWorkerClient() {
            override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? {
                val uri = request.url
                if (uri?.scheme.equals("http", ignoreCase = true) && !isPrivateOrLocalHost(uri?.host)) {
                    return blockedCleartextResponse()
                }
                return super.shouldInterceptRequest(request)
            }
        })
        configureWebView(webView)
        setupBackHandler()

        val prefs = getPreferences(MODE_PRIVATE)
        val rawPendingInvite = prefs.getString("pending_invite", null)?.trim().orEmpty()
        if (rawPendingInvite.isNotEmpty()) {
            prefs.edit().remove("pending_invite").apply()
        }
        val pendingInvite = rawPendingInvite.takeIf { INVITE_TOKEN_RE.matches(it) }
        val initialUrl = if (!pendingInvite.isNullOrEmpty()) "$APP_ORIGIN/app/#$pendingInvite" else APP_URL
        activeEntryUrl = initialUrl

        webView.postDelayed(showVpnHint, 3000)
        if (!pendingInvite.isNullOrEmpty() || savedInstanceState == null || savedInstanceState.getString("coreOrigin") != APP_ORIGIN || webView.restoreState(savedInstanceState) == null) {
            webView.loadUrl(initialUrl)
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
                webView.loadUrl(activeEntryUrl.ifEmpty { APP_URL })
            }
        }

        val switchBtn = Button(this).apply {
            text = "(сменить сервер)"
            isAllCaps = false
            setTextColor(Color.parseColor("#9B83AD"))
            setBackgroundColor(Color.TRANSPARENT)
            textSize = 13f
            typeface = Typeface.MONOSPACE
            setOnClickListener {
                showCorePickerDialog()
            }
        }

        container.addView(hint)
        container.addView(retryBtn)
        container.addView(switchBtn)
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
            allowFileAccess = false
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "$userAgentString AmadeusAndroid/$APP_VERSION"
            webViewUserAgent = userAgentString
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
                val uri = request?.url ?: return true
                if (isSameCoreOrigin(uri, APP_ORIGIN)) {
                    return false
                }
                return try {
                    val scheme = uri.scheme?.lowercase()
                    if (request.isForMainFrame && (scheme == "https" || scheme == "http" || scheme == "mailto" || scheme == "tg")) {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    }
                    true
                } catch (_: Exception) {
                    true
                }
            }

            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                val uri = request?.url
                if (uri?.scheme.equals("http", ignoreCase = true) && !isPrivateOrLocalHost(uri?.host)) {
                    return blockedCleartextResponse()
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                super.onPageCommitVisible(view, url)
                if (!lastMainFrameFailed && url == wv.url) {
                    activeEntryUrl = APP_URL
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
                val wantsAudio = request.resources?.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE) == true
                if (!wantsAudio || !isSameCoreOrigin(request.origin, APP_ORIGIN)) {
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

        wv.setDownloadListener { url, userAgent, contentDisposition, mimeType, contentLength ->
            ensureNotificationPermission()
            val id = FileDownloadManager.enqueueUrlDownload(
                context = this,
                coreOrigin = APP_ORIGIN,
                rawUrl = url,
                suggestedFilename = null,
                userAgent = userAgent ?: webViewUserAgent,
                contentDisposition = contentDisposition,
                mimeType = mimeType,
                expectedContentLength = contentLength
            )
            if (id <= 0) {
                Toast.makeText(this, "не удалось начать загрузку", Toast.LENGTH_SHORT).show()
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
            val id = notifIdSeq.incrementAndGet()
            alertNotifIds.add(id)
            NotificationManagerCompat.from(this).notify(id, notification)
        } catch (_: SecurityException) {
        } catch (_: Exception) {}
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("coreOrigin", APP_ORIGIN)
        webView.saveState(outState)
    }

    override fun onResume() {
        super.onResume()
        isActivityVisible = true
        try {
            val nm = NotificationManagerCompat.from(this)
            val ids = alertNotifIds.toList()
            alertNotifIds.clear()
            for (id in ids) {
                nm.cancel(id)
            }
        } catch (_: Exception) {}
    }

    override fun onPause() {
        isActivityVisible = false
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onDestroy() {
        FileDownloadManager.setEventListener(null)
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        webView.removeCallbacks(showVpnHint)
        pluginViews.clear()
        webView.destroy()
        super.onDestroy()
    }
}
