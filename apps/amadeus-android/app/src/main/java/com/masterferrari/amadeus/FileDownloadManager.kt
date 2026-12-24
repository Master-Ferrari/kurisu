package com.masterferrari.amadeus

import android.Manifest
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.SystemClock
import android.provider.MediaStore
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

internal object FileDownloadManager {

    private const val CHANNEL_PROGRESS_ID = "amadeus_downloads_progress"
    private const val CHANNEL_DONE_ID = "amadeus_downloads_done"
    private const val ACTION_CANCEL_DOWNLOAD = "com.masterferrari.amadeus.ACTION_CANCEL_DOWNLOAD"
    private const val EXTRA_DOWNLOAD_ID = "download_id"
    private const val DOWNLOAD_SUBDIR = "Amadeus"
    private const val PROGRESS_THROTTLE_MS = 350L
    private const val MAX_REDIRECTS = 6
    private const val MAX_BLOB_SESSIONS = 8
    private const val MAX_BLOB_BYTES = 256L * 1024L * 1024L

    private val initialized = AtomicBoolean(false)
    private val notifIdSeq = AtomicInteger(50_000)
    private val executor = Executors.newFixedThreadPool(3)
    private val activeTasks = ConcurrentHashMap<Int, DownloadTaskState>()
    private val blobSessions = ConcurrentHashMap<Int, BlobSession>()

    @Volatile
    private var appContext: Context? = null

    @Volatile
    private var eventListener: ((JSONObject) -> Unit)? = null

    private data class DownloadTaskState(
        val progressNotifId: Int,
        val filename: String,
        val cancelled: AtomicBoolean = AtomicBoolean(false),
        @Volatile var connection: HttpURLConnection? = null
    )

    private class BlobSession(
        val progressNotifId: Int,
        var filename: String,
        val mimeType: String,
        val totalBytes: Long,
        val sink: OutputSink,
        val cancelled: AtomicBoolean = AtomicBoolean(false),
        var writtenBytes: Long = 0L,
        var lastNotifyMs: Long = 0L
    )

    private class OutputSink(
        val outputStream: OutputStream,
        val mediaUri: Uri?,
        val legacyTempFile: File?,
        val legacyFinalFile: File?,
        val locationLabel: String
    )

    private val cancelReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent?) {
            if (intent?.action != ACTION_CANCEL_DOWNLOAD) return
            val id = intent.getIntExtra(EXTRA_DOWNLOAD_ID, -1)
            if (id <= 0) return
            cancelDownload(id)
        }
    }

    fun init(context: Context) {
        val ctx = context.applicationContext
        appContext = ctx
        ensureChannels(ctx)
        if (initialized.compareAndSet(false, true)) {
            val filter = IntentFilter(ACTION_CANCEL_DOWNLOAD)
            try {
                ContextCompat.registerReceiver(
                    ctx,
                    cancelReceiver,
                    filter,
                    ContextCompat.RECEIVER_NOT_EXPORTED
                )
            } catch (_: Exception) {}
        }
    }

    fun setEventListener(listener: ((JSONObject) -> Unit)?) {
        eventListener = listener
    }

    fun ensureChannels(context: Context) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val progressChannel = NotificationChannel(
            CHANNEL_PROGRESS_ID,
            "Загрузки Amadeus",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Прогресс скачивания файлов"
            setShowBadge(false)
            setSound(null, null)
            enableVibration(false)
        }
        val doneChannel = NotificationChannel(
            CHANNEL_DONE_ID,
            "Завершённые загрузки",
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = "Уведомления о завершённых загрузках файлов"
            enableVibration(false)
        }
        nm.createNotificationChannel(progressChannel)
        nm.createNotificationChannel(doneChannel)
    }

    private fun canPostNotifications(ctx: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(
                ctx,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        }
        return true
    }

    fun enqueueUrlDownload(
        context: Context,
        coreOrigin: String,
        rawUrl: String,
        suggestedFilename: String?,
        userAgent: String?,
        contentDisposition: String?,
        mimeType: String?,
        expectedContentLength: Long = -1L
    ): Int {
        init(context)
        val ctx = context.applicationContext
        val uri = try {
            Uri.parse(rawUrl.trim())
        } catch (_: Exception) {
            emitEvent(0, suggestedFilename ?: "файл", "error", 0, 0, error = "некорректный адрес загрузки")
            return -1
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        if (scheme != "https" && scheme != "http") {
            emitEvent(0, suggestedFilename ?: "файл", "error", 0, 0, error = "неподдерживаемый протокол загрузки")
            return -1
        }
        if (scheme == "http" && !MainActivity.isPrivateOrLocalHost(uri.host)) {
            emitEvent(0, suggestedFilename ?: "файл", "error", 0, 0, error = "небезопасный http:// запрещён")
            return -1
        }

        val initialName = resolveDownloadFilename(
            suggested = suggestedFilename,
            contentDisposition = contentDisposition,
            url = rawUrl,
            mimeType = mimeType
        )
        val progressNotifId = notifIdSeq.incrementAndGet()
        val taskState = DownloadTaskState(progressNotifId = progressNotifId, filename = initialName)
        activeTasks[progressNotifId] = taskState

        postProgressNotification(ctx, progressNotifId, initialName, 0L, expectedContentLength)
        emitEvent(progressNotifId, initialName, "downloading", 0L, expectedContentLength)

        executor.execute {
            runUrlDownload(
                ctx = ctx,
                coreOrigin = coreOrigin,
                task = taskState,
                rawUrl = rawUrl.trim(),
                suggestedFilename = suggestedFilename,
                userAgent = userAgent,
                initialDisposition = contentDisposition,
                initialMime = mimeType
            )
        }
        return progressNotifId
    }

    private fun runUrlDownload(
        ctx: Context,
        coreOrigin: String,
        task: DownloadTaskState,
        rawUrl: String,
        suggestedFilename: String?,
        userAgent: String?,
        initialDisposition: String?,
        initialMime: String?
    ) {
        var currentUrl = rawUrl
        var filename = task.filename
        var sink: OutputSink? = null
        var conn: HttpURLConnection? = null
        try {
            var responseCode = -1
            for (hop in 0..MAX_REDIRECTS) {
                if (task.cancelled.get()) throw CancelledException()
                val curUri = Uri.parse(currentUrl)
                val scheme = curUri.scheme?.lowercase(Locale.ROOT)
                if (scheme != "https" && scheme != "http") {
                    throw IOException("неподдерживаемый протокол загрузки")
                }
                if (scheme == "http" && !MainActivity.isPrivateOrLocalHost(curUri.host)) {
                    throw IOException("небезопасный http:// запрещён")
                }

                val c = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = 20_000
                    readTimeout = 60_000
                    requestMethod = "GET"
                    if (!userAgent.isNullOrBlank()) {
                        setRequestProperty("User-Agent", userAgent)
                    }
                    if (MainActivity.isSameCoreOrigin(curUri, coreOrigin)) {
                        val cookies = CookieManager.getInstance().getCookie(currentUrl)
                        if (!cookies.isNullOrBlank()) {
                            setRequestProperty("Cookie", cookies)
                        }
                    }
                }
                conn = c
                task.connection = c
                responseCode = c.responseCode
                if (responseCode in listOf(301, 302, 303, 307, 308)) {
                    val loc = c.getHeaderField("Location")
                    c.disconnect()
                    if (loc.isNullOrBlank()) throw IOException("пустое перенаправление")
                    currentUrl = URL(URL(currentUrl), loc).toString()
                    if (hop == MAX_REDIRECTS) throw IOException("слишком много перенаправлений")
                    continue
                }
                break
            }

            val activeConn = conn ?: throw IOException("не удалось открыть соединение")
            if (responseCode !in 200..299) {
                throw IOException("сервер вернул ошибку $responseCode")
            }

            val headerDisposition = activeConn.getHeaderField("Content-Disposition") ?: initialDisposition
            val headerMime = activeConn.contentType?.substringBefore(';')?.trim()?.takeIf { it.isNotEmpty() }
                ?: initialMime?.substringBefore(';')?.trim()?.takeIf { it.isNotEmpty() }
            filename = resolveDownloadFilename(
                suggested = suggestedFilename,
                contentDisposition = headerDisposition,
                url = currentUrl,
                mimeType = headerMime
            )
            val resolvedMime = resolveMimeType(filename, headerMime)
            val totalBytes = activeConn.contentLengthLong

            sink = openOutputSink(ctx, filename, resolvedMime)
            val buf = ByteArray(32 * 1024)
            var downloaded = 0L
            var lastUpdateMs = 0L

            activeConn.inputStream.use { input ->
                while (true) {
                    if (task.cancelled.get()) throw CancelledException()
                    val n = input.read(buf)
                    if (n == -1) break
                    if (n > 0) {
                        sink.outputStream.write(buf, 0, n)
                        downloaded += n
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastUpdateMs >= PROGRESS_THROTTLE_MS) {
                            lastUpdateMs = now
                            postProgressNotification(ctx, task.progressNotifId, filename, downloaded, totalBytes)
                            emitEvent(task.progressNotifId, filename, "downloading", downloaded, totalBytes)
                        }
                    }
                }
            }

            if (task.cancelled.get()) throw CancelledException()
            if (totalBytes > 0 && downloaded < totalBytes) {
                throw IOException("загрузка прервалась не полностью")
            }

            val savedUri = sink.mediaUri
            val locationLabel = sink.locationLabel
            val finalName = finalizeOutputSink(ctx, sink, filename)
            sink = null
            cancelNotification(ctx, task.progressNotifId)
            postCompletedNotification(
                ctx = ctx,
                filename = finalName,
                mimeType = resolvedMime,
                sizeBytes = downloaded,
                contentUri = savedUri,
                locationLabel = locationLabel
            )
            emitEvent(
                id = task.progressNotifId,
                name = finalName,
                stage = "done",
                downloaded = downloaded,
                total = downloaded,
                location = locationLabel
            )
        } catch (_: CancelledException) {
            abortOutputSink(ctx, sink)
            cancelNotification(ctx, task.progressNotifId)
            emitEvent(task.progressNotifId, filename, "cancelled", 0L, 0L)
        } catch (err: Exception) {
            abortOutputSink(ctx, sink)
            cancelNotification(ctx, task.progressNotifId)
            val msg = err.message?.take(160)?.ifBlank { "ошибка загрузки" } ?: "ошибка загрузки"
            postFailedNotification(ctx, filename, msg)
            emitEvent(task.progressNotifId, filename, "error", 0L, 0L, error = msg)
        } finally {
            activeTasks.remove(task.progressNotifId)
            try {
                conn?.disconnect()
            } catch (_: Exception) {}
        }
    }

    fun beginBlobDownload(
        context: Context,
        suggestedFilename: String?,
        mimeType: String?,
        totalBytes: Long
    ): Int {
        init(context)
        val ctx = context.applicationContext
        if (blobSessions.size >= MAX_BLOB_SESSIONS) {
            return -1
        }
        val filename = sanitizeFilename(suggestedFilename) ?: "file"
        val resolvedMime = resolveMimeType(filename, mimeType)
        val progressNotifId = notifIdSeq.incrementAndGet()
        val sink = try {
            openOutputSink(ctx, filename, resolvedMime)
        } catch (err: Exception) {
            val msg = err.message ?: "нет доступа к папке загрузок"
            postFailedNotification(ctx, filename, msg)
            emitEvent(progressNotifId, filename, "error", 0L, 0L, error = msg)
            return -1
        }
        val session = BlobSession(
            progressNotifId = progressNotifId,
            filename = filename,
            mimeType = resolvedMime,
            totalBytes = totalBytes,
            sink = sink
        )
        blobSessions[progressNotifId] = session
        postProgressNotification(ctx, progressNotifId, filename, 0L, totalBytes)
        emitEvent(progressNotifId, filename, "downloading", 0L, totalBytes)
        return progressNotifId
    }

    fun writeBlobChunk(id: Int, base64Chunk: String): Boolean {
        val ctx = appContext ?: return false
        val session = blobSessions[id] ?: return false
        if (session.cancelled.get()) return false
        if (base64Chunk.isEmpty()) return true
        return try {
            val bytes = Base64.decode(base64Chunk, Base64.DEFAULT)
            synchronized(session) {
                if (session.cancelled.get()) return false
                if (session.writtenBytes + bytes.size > MAX_BLOB_BYTES) {
                    throw IOException("файл превышает допустимый размер")
                }
                session.sink.outputStream.write(bytes)
                session.writtenBytes += bytes.size
                val now = SystemClock.elapsedRealtime()
                if (now - session.lastNotifyMs >= PROGRESS_THROTTLE_MS) {
                    session.lastNotifyMs = now
                    postProgressNotification(ctx, session.progressNotifId, session.filename, session.writtenBytes, session.totalBytes)
                    emitEvent(session.progressNotifId, session.filename, "downloading", session.writtenBytes, session.totalBytes)
                }
            }
            true
        } catch (err: Exception) {
            abortBlobDownload(id, err.message ?: "ошибка записи файла")
            false
        }
    }

    fun finishBlobDownload(id: Int): Boolean {
        val ctx = appContext ?: return false
        val session = blobSessions.remove(id) ?: return false
        return synchronized(session) {
            if (session.cancelled.get()) {
                abortOutputSink(ctx, session.sink)
                cancelNotification(ctx, session.progressNotifId)
                return@synchronized false
            }
            try {
                val savedUri = session.sink.mediaUri
                val locationLabel = session.sink.locationLabel
                val finalName = finalizeOutputSink(ctx, session.sink, session.filename)
                cancelNotification(ctx, session.progressNotifId)
                postCompletedNotification(
                    ctx = ctx,
                    filename = finalName,
                    mimeType = session.mimeType,
                    sizeBytes = session.writtenBytes,
                    contentUri = savedUri,
                    locationLabel = locationLabel
                )
                emitEvent(
                    id = session.progressNotifId,
                    name = finalName,
                    stage = "done",
                    downloaded = session.writtenBytes,
                    total = session.writtenBytes,
                    location = locationLabel
                )
                true
            } catch (err: Exception) {
                abortOutputSink(ctx, session.sink)
                cancelNotification(ctx, session.progressNotifId)
                val msg = err.message ?: "ошибка сохранения файла"
                postFailedNotification(ctx, session.filename, msg)
                emitEvent(session.progressNotifId, session.filename, "error", 0L, 0L, error = msg)
                false
            }
        }
    }

    fun abortBlobDownload(id: Int, reason: String? = null) {
        val ctx = appContext ?: return
        val session = blobSessions.remove(id) ?: return
        synchronized(session) {
            session.cancelled.set(true)
            abortOutputSink(ctx, session.sink)
            cancelNotification(ctx, session.progressNotifId)
            if (!reason.isNullOrBlank()) {
                postFailedNotification(ctx, session.filename, reason)
                emitEvent(session.progressNotifId, session.filename, "error", 0L, 0L, error = reason)
            } else {
                emitEvent(session.progressNotifId, session.filename, "cancelled", 0L, 0L)
            }
        }
    }

    private fun cancelDownload(id: Int) {
        val ctx = appContext ?: return
        activeTasks[id]?.let { task ->
            task.cancelled.set(true)
            try {
                task.connection?.disconnect()
            } catch (_: Exception) {}
            cancelNotification(ctx, id)
        }
        blobSessions.remove(id)?.let { session ->
            synchronized(session) {
                session.cancelled.set(true)
                abortOutputSink(ctx, session.sink)
                cancelNotification(ctx, id)
                emitEvent(id, session.filename, "cancelled", 0L, 0L)
            }
        }
    }

    private fun openOutputSink(ctx: Context, filename: String, mimeType: String): OutputSink {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = ctx.contentResolver
            val relPath = "${Environment.DIRECTORY_DOWNLOADS}/$DOWNLOAD_SUBDIR"
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, filename)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, relPath)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("не удалось создать файл в Downloads/$DOWNLOAD_SUBDIR")
            val os = resolver.openOutputStream(uri)
            if (os == null) {
                try {
                    resolver.delete(uri, null, null)
                } catch (_: Exception) {}
                throw IOException("не удалось открыть файл для записи")
            }
            return OutputSink(
                outputStream = os,
                mediaUri = uri,
                legacyTempFile = null,
                legacyFinalFile = null,
                locationLabel = "Downloads/$DOWNLOAD_SUBDIR"
            )
        }

        val canWritePublic = ContextCompat.checkSelfPermission(
            ctx,
            Manifest.permission.WRITE_EXTERNAL_STORAGE
        ) == PackageManager.PERMISSION_GRANTED
        @Suppress("DEPRECATION")
        val baseDir = if (canWritePublic) {
            File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), DOWNLOAD_SUBDIR)
        } else {
            File(ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: ctx.filesDir, DOWNLOAD_SUBDIR)
        }
        if (!baseDir.exists() && !baseDir.mkdirs()) {
            throw IOException("не удалось создать папку загрузок")
        }
        val finalFile = deduplicateFile(baseDir, filename)
        val tmpFile = File(baseDir, ".${finalFile.name}.part")
        return OutputSink(
            outputStream = FileOutputStream(tmpFile),
            mediaUri = null,
            legacyTempFile = tmpFile,
            legacyFinalFile = finalFile,
            locationLabel = if (canWritePublic) "Downloads/$DOWNLOAD_SUBDIR" else "файлы Amadeus"
        )
    }

    private fun finalizeOutputSink(ctx: Context, sink: OutputSink, fallbackName: String): String {
        sink.outputStream.flush()
        sink.outputStream.close()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && sink.mediaUri != null) {
            val resolver = ctx.contentResolver
            val done = ContentValues().apply {
                put(MediaStore.Downloads.IS_PENDING, 0)
            }
            resolver.update(sink.mediaUri, done, null, null)
            return queryDisplayName(ctx, sink.mediaUri) ?: fallbackName
        }
        val tmp = sink.legacyTempFile
        val dst = sink.legacyFinalFile
        if (tmp != null && dst != null) {
            if (!tmp.renameTo(dst)) {
                throw IOException("не удалось сохранить файл")
            }
            return dst.name
        }
        return fallbackName
    }

    private fun abortOutputSink(ctx: Context, sink: OutputSink?) {
        if (sink == null) return
        try {
            sink.outputStream.close()
        } catch (_: Exception) {}
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && sink.mediaUri != null) {
            try {
                ctx.contentResolver.delete(sink.mediaUri, null, null)
            } catch (_: Exception) {}
        }
        try {
            sink.legacyTempFile?.delete()
        } catch (_: Exception) {}
    }

    private fun queryDisplayName(ctx: Context, uri: Uri): String? {
        return try {
            ctx.contentResolver.query(
                uri,
                arrayOf(MediaStore.MediaColumns.DISPLAY_NAME),
                null,
                null,
                null
            )?.use { cursor ->
                if (cursor.moveToFirst()) cursor.getString(0) else null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun deduplicateFile(dir: File, filename: String): File {
        var candidate = File(dir, filename)
        if (!candidate.exists()) return candidate
        val dot = filename.lastIndexOf('.')
        val stem = if (dot > 0) filename.substring(0, dot) else filename
        val ext = if (dot > 0) filename.substring(dot) else ""
        for (i in 1..999) {
            candidate = File(dir, "$stem ($i)$ext")
            if (!candidate.exists()) return candidate
        }
        return File(dir, "${stem}_${System.currentTimeMillis()}$ext")
    }

    private fun postProgressNotification(
        ctx: Context,
        notifId: Int,
        filename: String,
        downloaded: Long,
        total: Long
    ) {
        if (!canPostNotifications(ctx)) return
        ensureChannels(ctx)
        val indeterminate = total <= 0L
        val percent = if (total > 0L) ((downloaded * 100L) / total).toInt().coerceIn(0, 100) else 0
        val statusText = when {
            total > 0L -> "$percent% · ${formatBytes(downloaded)} / ${formatBytes(total)}"
            downloaded > 0L -> "скачано ${formatBytes(downloaded)}…"
            else -> "подготовка загрузки…"
        }

        val openAppIntent = Intent(ctx, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val openAppPi = PendingIntent.getActivity(ctx, notifId, openAppIntent, piFlags)

        val cancelIntent = Intent(ACTION_CANCEL_DOWNLOAD).apply {
            setPackage(ctx.packageName)
            putExtra(EXTRA_DOWNLOAD_ID, notifId)
        }
        val cancelPi = PendingIntent.getBroadcast(ctx, notifId, cancelIntent, piFlags)

        val notif = NotificationCompat.Builder(ctx, CHANNEL_PROGRESS_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setColor(Color.parseColor("#FF6B98"))
            .setContentTitle(filename.take(120))
            .setContentText(statusText)
            .setProgress(100, percent, indeterminate)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openAppPi)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "отмена", cancelPi)
            .build()

        try {
            NotificationManagerCompat.from(ctx).notify(notifId, notif)
        } catch (_: SecurityException) {
        } catch (_: Exception) {}
    }

    private fun postCompletedNotification(
        ctx: Context,
        filename: String,
        mimeType: String,
        sizeBytes: Long,
        contentUri: Uri?,
        locationLabel: String
    ) {
        if (!canPostNotifications(ctx)) return
        ensureChannels(ctx)
        val doneId = notifIdSeq.incrementAndGet()
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

        val downloadsIntent = Intent(DownloadManager.ACTION_VIEW_DOWNLOADS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val downloadsPi = PendingIntent.getActivity(ctx, doneId + 1, downloadsIntent, piFlags)

        val openPi = if (contentUri != null && mimeType != "application/octet-stream") {
            val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, mimeType)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            PendingIntent.getActivity(ctx, doneId, viewIntent, piFlags)
        } else {
            downloadsPi
        }

        val body = "сохранено в $locationLabel · ${formatBytes(sizeBytes)}"
        val notif = NotificationCompat.Builder(ctx, CHANNEL_DONE_ID)
            .setSmallIcon(R.drawable.ic_stat_amadeus)
            .setColor(Color.parseColor("#FF6B98"))
            .setContentTitle(filename.take(120))
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setOngoing(false)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setContentIntent(openPi)
            .addAction(android.R.drawable.ic_menu_view, "загрузки", downloadsPi)
            .build()

        try {
            NotificationManagerCompat.from(ctx).notify(doneId, notif)
        } catch (_: SecurityException) {
        } catch (_: Exception) {}
    }

    private fun postFailedNotification(ctx: Context, filename: String, reason: String) {
        if (!canPostNotifications(ctx)) return
        ensureChannels(ctx)
        val failId = notifIdSeq.incrementAndGet()
        val openAppIntent = Intent(ctx, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val openAppPi = PendingIntent.getActivity(ctx, failId, openAppIntent, piFlags)
        val body = "ошибка загрузки: ${reason.take(160)}"

        val notif = NotificationCompat.Builder(ctx, CHANNEL_DONE_ID)
            .setSmallIcon(R.drawable.ic_stat_amadeus)
            .setColor(Color.parseColor("#FF6B98"))
            .setContentTitle(filename.take(120))
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setOngoing(false)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setContentIntent(openAppPi)
            .build()

        try {
            NotificationManagerCompat.from(ctx).notify(failId, notif)
        } catch (_: SecurityException) {
        } catch (_: Exception) {}
    }

    private fun cancelNotification(ctx: Context, notifId: Int) {
        try {
            NotificationManagerCompat.from(ctx).cancel(notifId)
        } catch (_: Exception) {}
    }

    private fun emitEvent(
        id: Int,
        name: String,
        stage: String,
        downloaded: Long,
        total: Long,
        location: String? = null,
        error: String? = null
    ) {
        val listener = eventListener ?: return
        val percent = when {
            stage == "done" -> 100
            total > 0L -> ((downloaded * 100L) / total).toInt().coerceIn(0, 100)
            else -> 0
        }
        val obj = JSONObject().apply {
            put("id", id.toString())
            put("name", name)
            put("stage", stage)
            put("downloaded", downloaded)
            put("total", total)
            put("percent", percent)
            if (!location.isNullOrBlank()) put("location", location)
            if (!error.isNullOrBlank()) put("error", error)
        }
        listener(obj)
    }

    private fun resolveDownloadFilename(
        suggested: String?,
        contentDisposition: String?,
        url: String,
        mimeType: String?
    ): String {
        val fromCd = parseContentDispositionFilename(contentDisposition)
        val fromSuggested = sanitizeFilename(suggested)
        val fromUrl = sanitizeFilename(URLUtil.guessFileName(url, contentDisposition, mimeType))
        val chosen = when {
            !fromSuggested.isNullOrBlank() -> fromSuggested
            !fromCd.isNullOrBlank() -> fromCd
            !fromUrl.isNullOrBlank() -> fromUrl
            else -> "file"
        }
        if (chosen.contains('.')) return chosen
        val fallbackExt = fromCd?.substringAfterLast('.', "")
            ?.takeIf { it.length in 1..12 && it.all(Char::isLetterOrDigit) }
            ?: mimeType?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
                ?.takeIf { it.length in 1..12 && it.all(Char::isLetterOrDigit) }
        return if (!fallbackExt.isNullOrBlank()) "$chosen.$fallbackExt" else chosen
    }

    private fun parseContentDispositionFilename(cd: String?): String? {
        if (cd.isNullOrBlank()) return null
        val starMatch = Regex("""filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)""").find(cd)
        if (starMatch != null) {
            val raw = starMatch.groupValues[1].trim().trim('"', '\'')
            val decoded = try {
                URLDecoder.decode(raw, "UTF-8")
            } catch (_: Exception) {
                raw
            }
            sanitizeFilename(decoded)?.let { return it }
        }
        val quotedMatch = Regex("""filename\s*=\s*"([^"\r\n]+)"""").find(cd)
        if (quotedMatch != null) {
            sanitizeFilename(quotedMatch.groupValues[1])?.let { return it }
        }
        val plainMatch = Regex("""filename\s*=\s*([^;\r\n]+)""").find(cd)
        if (plainMatch != null) {
            sanitizeFilename(plainMatch.groupValues[1].trim().trim('"', '\''))?.let { return it }
        }
        return null
    }

    private fun sanitizeFilename(raw: String?): String? {
        if (raw.isNullOrBlank()) return null
        val base = raw.trim().substringAfterLast('/').substringAfterLast('\\')
        val sb = StringBuilder(base.length)
        for (ch in base) {
            if (ch.code < 0x20 || ch.code == 0x7f) continue
            sb.append(
                when (ch) {
                    '<', '>', ':', '"', '|', '?', '*' -> '_'
                    else -> ch
                }
            )
        }
        var clean = sb.toString().trim().trimEnd('.', ' ')
        if (clean.isEmpty() || clean == "." || clean == "..") return null
        if (clean.length > 180) {
            val dot = clean.lastIndexOf('.')
            clean = if (dot > 0 && clean.length - dot <= 16) {
                clean.substring(0, 180 - (clean.length - dot)) + clean.substring(dot)
            } else {
                clean.substring(0, 180)
            }
        }
        return clean
    }

    private fun resolveMimeType(filename: String, rawMime: String?): String {
        val cleaned = rawMime?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)
        if (!cleaned.isNullOrBlank() && cleaned != "application/octet-stream" && cleaned != "*/*") {
            return cleaned
        }
        val ext = filename.substringAfterLast('.', "").lowercase(Locale.ROOT)
        if (ext.isNotEmpty()) {
            val guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
            if (!guessed.isNullOrBlank()) return guessed
        }
        return "application/octet-stream"
    }

    private fun formatBytes(bytes: Long): String {
        if (bytes < 1024L) return "$bytes Б"
        val kb = bytes / 1024.0
        if (kb < 1024.0) return String.format(Locale.US, "%.1f КБ", kb)
        val mb = kb / 1024.0
        if (mb < 1024.0) return String.format(Locale.US, "%.1f МБ", mb)
        val gb = mb / 1024.0
        return String.format(Locale.US, "%.2f ГБ", gb)
    }

    private class CancelledException : Exception()
}
