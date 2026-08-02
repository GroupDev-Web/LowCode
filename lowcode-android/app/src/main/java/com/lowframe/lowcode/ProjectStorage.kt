package com.lowframe.lowcode

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.documentfile.provider.DocumentFile
import java.io.ByteArrayOutputStream

/**
 * Reads/writes files inside a folder the user picked via the system folder
 * picker (Storage Access Framework). There's no general filesystem access on
 * Android without this — write_file resolves every path against this tree.
 */
class ProjectStorage(private val context: Context) {
    private val prefs = context.getSharedPreferences("lowcode_project", Context.MODE_PRIVATE)

    var treeUri: Uri? = prefs.getString("tree_uri", null)?.let(Uri::parse)
        private set

    val rootName: String?
        get() = treeUri?.let { DocumentFile.fromTreeUri(context, it) }?.name

    fun setTree(uri: Uri) {
        context.contentResolver.takePersistableUriPermission(
            uri,
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
        )
        treeUri = uri
        prefs.edit().putString("tree_uri", uri.toString()).apply()
    }

    private fun root(): DocumentFile {
        val uri = treeUri ?: throw IllegalStateException("No project folder selected yet.")
        return DocumentFile.fromTreeUri(context, uri) ?: throw IllegalStateException("Project folder is no longer accessible.")
    }

    /** Top-level file/folder names, for giving the model a bit of project context without a shell. */
    fun listTopLevel(limit: Int = 40): List<String> {
        return try {
            root().listFiles()
                .filter { !(it.name ?: "").startsWith(".") }
                .take(limit)
                .map { if (it.isDirectory) "${it.name}/" else it.name ?: "" }
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun readFile(relativePath: String): String? {
        val segments = splitPath(relativePath)
        var dir = root()
        for (index in 0 until segments.size - 1) {
            dir = dir.findFile(segments[index]) ?: return null
        }
        val file = dir.findFile(segments.last()) ?: return null
        if (!file.exists() || file.isDirectory) return null
        return context.contentResolver.openInputStream(file.uri)?.use { stream ->
            val buffer = ByteArrayOutputStream()
            stream.copyTo(buffer)
            buffer.toString("UTF-8")
        }
    }

    /** Writes content, creating any missing parent directories. Returns the previous content, or null if the file is new. */
    fun writeFile(relativePath: String, content: String): String? {
        val segments = splitPath(relativePath)
        var dir = root()
        for (index in 0 until segments.size - 1) {
            val name = segments[index]
            dir = dir.findFile(name)?.takeIf { it.isDirectory } ?: dir.createDirectory(name)
                ?: throw IllegalStateException("Couldn't create folder \"$name\".")
        }

        val fileName = segments.last()
        val existing = dir.findFile(fileName)
        val previous = if (existing != null && existing.isFile) readTextOf(existing.uri) else null

        val target = existing ?: dir.createFile("application/octet-stream", fileName)
            ?: throw IllegalStateException("Couldn't create file \"$fileName\".")

        context.contentResolver.openOutputStream(target.uri, "wt")?.use { stream ->
            stream.write(content.toByteArray(Charsets.UTF_8))
        } ?: throw IllegalStateException("Couldn't open \"$relativePath\" for writing.")

        return previous
    }

    private fun readTextOf(uri: Uri): String? = try {
        context.contentResolver.openInputStream(uri)?.use { stream ->
            val buffer = ByteArrayOutputStream()
            stream.copyTo(buffer)
            buffer.toString("UTF-8")
        }
    } catch (_: Exception) {
        null
    }

    private fun splitPath(path: String): List<String> {
        val segments = path.trim().trim('/').split('/').filter { it.isNotBlank() && it != "." }
        if (segments.isEmpty() || segments.any { it == ".." }) {
            throw IllegalArgumentException("Invalid path: $path")
        }
        return segments
    }
}
