package com.example.offline

import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

data class SyncRunResult(
  val attemptedCount: Int,
  val syncedCount: Int,
  val failedCount: Int,
  val lastError: String? = null,
)

/**
 * Coordinates Offline-First persistence (Room) and automatic Google Sheets synchronization
 * via Google Apps Script (`syncOfflineBatch` with automatic per-operation fallback).
 */
class OfflineSyncRepository(
  private val dao: OfflineSyncDao,
  private val gasEndpoint: String = DEFAULT_GAS_ENDPOINT,
  private val httpClient: OkHttpClient =
    OkHttpClient.Builder()
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(25, TimeUnit.SECONDS)
      .writeTimeout(25, TimeUnit.SECONDS)
      .followRedirects(true)
      .followSslRedirects(true)
      .build(),
) {
  private val syncMutex = Mutex()

  val pendingOperations: Flow<List<PendingSyncEntity>> = dao.observePendingOperations()
  val pendingCount: Flow<Int> = dao.observePendingCount()

  suspend fun enqueueWrite(
    clientOpId: String,
    fnName: String,
    argsJson: String,
    summaryLabel: String,
  ): Int =
    withContext(Dispatchers.IO) {
      val cleanFn = fnName.trim()
      if (cleanFn.isBlank() || argsJson.isBlank()) {
        return@withContext dao.getPendingCountOnce()
      }
      if (!isValidWritePayload(cleanFn, argsJson)) {
        return@withContext dao.getPendingCountOnce()
      }

      val now = System.currentTimeMillis()
      val dedupKey = buildCanonicalDedupKey(cleanFn, argsJson)
      val existingList = dao.getAllPendingOperations()
      val matchingExisting =
        existingList.firstOrNull { op ->
          op.status != SyncStatus.SYNCING &&
            op.fnName == cleanFn &&
            buildCanonicalDedupKey(op.fnName, op.argsJson) == dedupKey
        }

      val targetOpId = matchingExisting?.clientOpId ?: clientOpId.ifBlank { "op_${now}" }
      val createdAt = matchingExisting?.createdAt ?: now

      dao.upsertPendingOperation(
        PendingSyncEntity(
          clientOpId = targetOpId,
          fnName = cleanFn,
          argsJson = argsJson,
          summaryLabel = summaryLabel.ifBlank { buildSummaryLabel(cleanFn, argsJson) },
          status = SyncStatus.PENDING,
          retryCount = 0,
          lastError = null,
          createdAt = createdAt,
          updatedAt = now,
        )
      )
      dao.getPendingCountOnce()
    }

  suspend fun deletePendingOperation(clientOpId: String) =
    withContext(Dispatchers.IO) {
      dao.deleteOperation(clientOpId)
    }

  suspend fun cacheReadResponse(cacheKey: String, fnName: String, responseJson: String) =
    withContext(Dispatchers.IO) {
      dao.upsertCachedResponse(
        CachedResponseEntity(
          cacheKey = cacheKey,
          fnName = fnName,
          responseJson = responseJson,
          updatedAt = System.currentTimeMillis(),
        )
      )
    }

  suspend fun getCachedResponse(cacheKey: String): String? =
    withContext(Dispatchers.IO) {
      dao.getCachedResponse(cacheKey)?.responseJson
    }

  suspend fun getAllPendingOperationsOnce(): List<PendingSyncEntity> =
    withContext(Dispatchers.IO) {
      dao.getAllPendingOperations()
    }

  /**
   * Reports stalled/failed local offline items to the central Google Sheet SyncLog
   * so Admin notifications & dashboard display mangkrak queues from any user's phone.
   */
  suspend fun reportFailedQueueToServer(items: List<PendingSyncEntity>) =
    withContext(Dispatchers.IO) {
      val failedItems = items.filter { it.status == SyncStatus.FAILED || it.retryCount > 0 }
      if (failedItems.isEmpty()) return@withContext
      runCatching {
        val arr = JSONArray()
        failedItems.take(25).forEach { op ->
          val meta = extractSenderMetadata(op.fnName, op.argsJson)
          arr.put(
            JSONObject().apply {
              put("clientOpId", op.clientOpId)
              put("fn", op.fnName)
              put("status", if (op.status == SyncStatus.FAILED) "FAILED" else "PENDING")
              put("summary", op.summaryLabel)
              put("petugas", meta.first)
              put("role", meta.second)
              put("error", op.lastError.orEmpty().take(240))
              put("retryCount", op.retryCount)
              put("createdAt", op.createdAt)
            }
          )
        }
        val req =
          JSONObject().apply {
            put("action", "reportOfflineQueueStatus")
            put("fn", "reportOfflineQueueStatus")
            put("args", JSONArray().put(JSONObject().put("items", arr)))
          }
        postJsonToGas(req.toString())
      }
    }

  suspend fun syncSingleOperationById(clientOpId: String): SyncRunResult =
    syncMutex.withLock {
      withContext(Dispatchers.IO) {
        val item = dao.getOperationById(clientOpId) ?: return@withContext SyncRunResult(0, 0, 0)
        dao.updateOperationStatus(item.clientOpId, SyncStatus.SYNCING)
        val batchOutcome = tryBatchSync(listOf(item))
        if (batchOutcome != null) {
          return@withContext batchOutcome
        }
        val err = sendSingleOperation(item)
        if (err == null) {
          dao.deleteOperation(item.clientOpId)
          SyncRunResult(attemptedCount = 1, syncedCount = 1, failedCount = 0)
        } else {
          dao.markOperationFailed(item.clientOpId, SyncStatus.FAILED, err)
          SyncRunResult(attemptedCount = 1, syncedCount = 0, failedCount = 1, lastError = err)
        }
      }
    }

  /**
   * Executes a read-only GAS function directly over HTTP so background WorkManager
   * can detect new Pengumuman, Galeri, or Kotak Saran even when the app is closed.
   */
  suspend fun fetchGasReadOnce(fnName: String, args: JSONArray = JSONArray()): String? =
    withContext(Dispatchers.IO) {
      runCatching {
        val payloadObj =
          JSONObject().apply {
            put("fn", fnName)
            put("action", fnName)
            put("args", args)
          }
        val encoded = URLEncoder.encode(payloadObj.toString(), "UTF-8")
        val url = "$gasEndpoint?payload=$encoded"
        val request =
          Request.Builder()
            .url(url)
            .get()
            .header("Accept", "application/json, text/plain, */*")
            .build()
        httpClient.newCall(request).execute().use { response ->
          if (!response.isSuccessful) return@use null
          response.body?.string()?.trim()
        }
      }.getOrNull()
    }

  suspend fun syncAllPending(): SyncRunResult =
    syncMutex.withLock {
      withContext(Dispatchers.IO) {
        val pending = dao.getAllPendingOperations()
        if (pending.isEmpty()) {
          return@withContext SyncRunResult(0, 0, 0)
        }

        pending.forEach { dao.updateOperationStatus(it.clientOpId, SyncStatus.SYNCING) }

        // 1. Try batch endpoint `syncOfflineBatch` first (fast + idempotent with Apps Script SyncLog)
        val batchOutcome = tryBatchSync(pending)
        if (batchOutcome != null) {
          return@withContext batchOutcome
        }

        // 2. Fallback to sending each operation individually for compatibility with existing Apps Script
        var synced = 0
        var failed = 0
        var lastError: String? = null

        for (item in pending) {
          val singleError = sendSingleOperation(item)
          if (singleError == null) {
            dao.deleteOperation(item.clientOpId)
            synced++
          } else {
            dao.markOperationFailed(item.clientOpId, SyncStatus.FAILED, singleError)
            failed++
            lastError = singleError
          }
        }

        SyncRunResult(
          attemptedCount = pending.size,
          syncedCount = synced,
          failedCount = failed,
          lastError = lastError,
        )
      }
    }

  private suspend fun tryBatchSync(items: List<PendingSyncEntity>): SyncRunResult? {
    return try {
      val batchArray = JSONArray()
      items.forEach { item ->
        val argsArr = parseArgsArray(item.argsJson)
        val meta = extractSenderMetadata(item.fnName, item.argsJson)
        batchArray.put(
          JSONObject().apply {
            put("clientOpId", item.clientOpId)
            put("fn", item.fnName)
            put("args", argsArr)
            put("summary", item.summaryLabel)
            put("petugas", meta.first)
            put("role", meta.second)
            put("createdAt", item.createdAt)
          }
        )
      }

      val requestJson =
        JSONObject().apply {
          put("action", "syncOfflineBatch")
          put("fn", "syncOfflineBatch")
          put("args", JSONArray().put(batchArray))
          put("payload", batchArray)
        }

      val bodyText = postJsonToGas(requestJson.toString())
      val parsed = JSONObject(bodyText)

      // Only treat as supported batch response if server explicitly returns `batchHandled: true`
      // or a `results` array matching our offline batch contract.
      if (!parsed.optBoolean("batchHandled", false) && !parsed.has("results")) {
        return null
      }

      val results = parsed.optJSONArray("results") ?: return null
      var synced = 0
      var failed = 0
      var lastError: String? = null
      val handledIds = mutableSetOf<String>()

      for (i in 0 until results.length()) {
        val entry = results.optJSONObject(i) ?: continue
        val opId = entry.optString("clientOpId", "")
        if (opId.isBlank()) continue
        handledIds.add(opId)

        val ok = entry.optBoolean("ok", false) || entry.optBoolean("duplicate", false)
        if (ok) {
          dao.deleteOperation(opId)
          synced++
        } else {
          val err = entry.optString("error", "Gagal sinkronisasi di server")
          dao.markOperationFailed(opId, SyncStatus.FAILED, err)
          failed++
          lastError = err
        }
      }

      // Mark any item missing from server response as pending again
      items.filter { it.clientOpId !in handledIds }.forEach {
        dao.updateOperationStatus(it.clientOpId, SyncStatus.PENDING)
      }

      SyncRunResult(
        attemptedCount = items.size,
        syncedCount = synced,
        failedCount = failed,
        lastError = lastError,
      )
    } catch (_: Exception) {
      null
    }
  }

  private fun sendSingleOperation(item: PendingSyncEntity): String? {
    return try {
      val argsArr = parseArgsArray(item.argsJson)
      val meta = extractSenderMetadata(item.fnName, item.argsJson)
      val requestJson =
        JSONObject().apply {
          put("action", item.fnName)
          put("fn", item.fnName)
          put("clientOpId", item.clientOpId)
          put("petugas", meta.first)
          put("role", meta.second)
          put("summary", item.summaryLabel)
          put("args", argsArr)
          if (argsArr.length() > 0) {
            put("payload", argsArr.get(0))
          }
        }

      val responseText = postJsonToGas(requestJson.toString()).trim()
      if (responseText.isEmpty()) return "Respons server kosong"

      if (responseText.startsWith("{")) {
        val obj = JSONObject(responseText)
        if (obj.has("success") && !obj.optBoolean("success", true)) {
          return obj.optString("message", obj.optString("error", "Operasi ditolak server"))
        }
        if (obj.has("error") && obj.optString("error").isNotBlank()) {
          return obj.optString("error")
        }
      }
      null
    } catch (e: Exception) {
      e.localizedMessage ?: "Gagal terhubung ke Google Apps Script"
    }
  }

  private fun postJsonToGas(jsonBody: String): String {
    val mediaType = "text/plain; charset=utf-8".toMediaType()
    val request =
      Request.Builder()
        .url(gasEndpoint)
        .post(jsonBody.toRequestBody(mediaType))
        .header("Accept", "application/json, text/plain, */*")
        .build()

    httpClient.newCall(request).execute().use { response ->
      if (!response.isSuccessful) {
        throw IllegalStateException("HTTP ${response.code}")
      }
      return response.body?.string().orEmpty()
    }
  }

  companion object {
    const val DEFAULT_GAS_ENDPOINT =
      "https://script.google.com/macros/s/AKfycbxjwgHx5orME-93VGq7XYJVvRvkZGeUKTZaEsZuNrP__Mt9UKw3uonsiiwzFx3tndYpxg/exec"

    fun parseArgsArray(argsJson: String): JSONArray {
      return try {
        JSONArray(argsJson)
      } catch (_: Exception) {
        JSONArray()
      }
    }

    fun isValidWritePayload(fnName: String, argsJson: String): Boolean {
      val args = parseArgsArray(argsJson)
      return when (fnName) {
        "submitAbsensi" -> {
          val obj = args.optJSONObject(0) ?: return false
          val target = obj.optString("target").trim()
          val items = obj.optJSONArray("items") ?: return false
          target.isNotBlank() && items.length() > 0
        }
        "savePengumuman" -> args.optString(0).trim().isNotBlank()
        "saveSaran" -> args.optString(0).trim().isNotBlank() || args.optJSONObject(0) != null
        "saveFinancialData" -> args.optJSONObject(0) != null
        "saveIzinDigital" -> args.optJSONObject(0)?.optString("namaSantri")?.trim().orEmpty().isNotBlank()
        else -> true
      }
    }

    fun extractSenderMetadata(fnName: String, argsJson: String): Pair<String, String> {
      val args = parseArgsArray(argsJson)
      val firstObj = args.optJSONObject(0)
      val petugas =
        firstObj?.optString("petugas")?.takeIf { it.isNotBlank() }
          ?: firstObj?.optString("penulis")?.takeIf { it.isNotBlank() }
          ?: firstObj?.optString("pengirim")?.takeIf { it.isNotBlank() }
          ?: args.optString(1).takeIf { fnName == "savePengumuman" || fnName == "saveSaran" }
          ?: ""
      val role = firstObj?.optString("role").orEmpty()
      return petugas.trim() to role.trim()
    }

    /**
     * Generates a deterministic deduplication key so retrying or re-submitting the same logical
     * offline action replaces the existing PENDING/FAILED row instead of stacking duplicates.
     */
    fun buildCanonicalDedupKey(fnName: String, argsJson: String): String {
      val args = parseArgsArray(argsJson)
      val firstObj = args.optJSONObject(0)
      fun norm(v: String?): String = v.orEmpty().trim().lowercase().replace(Regex("\\s+"), " ")
      return when (fnName) {
        "submitAbsensi" -> {
          val type = norm(firstObj?.optString("type"))
          val tgl = norm(firstObj?.optString("tglSesi"))
          val target = norm(firstObj?.optString("target"))
          val isSingle = firstObj?.optBoolean("isSingleScanUpdate", false) == true
          val itemsArr = firstObj?.optJSONArray("items")
          val names =
            buildList {
              if (itemsArr != null) {
                for (i in 0 until itemsArr.length()) {
                  val nm = norm(itemsArr.optJSONObject(i)?.optString("nama"))
                  if (nm.isNotBlank()) add(nm)
                }
              }
            }.sorted()
          if (isSingle && names.isNotEmpty()) {
            "submitAbsensi|single|$type|$tgl|$target|${names.first()}"
          } else {
            "submitAbsensi|batch|$type|$tgl|$target|${names.joinToString(",")}"
          }
        }
        "saveFinancialData" -> {
          val cat = norm(args.optString(1))
          val idOrTgl = norm(firstObj?.optString("id")).ifBlank { norm(firstObj?.optString("tanggal")) }
          val ket = norm(firstObj?.optString("keterangan"))
          val nom = norm(firstObj?.optString("nominal"))
          "saveFinancialData|$cat|$idOrTgl|$ket|$nom"
        }
        "savePengumuman" -> "savePengumuman|${norm(args.optString(0))}|${norm(args.optString(1))}"
        "saveSaran" -> "saveSaran|${norm(args.optString(0))}|${norm(args.optString(1))}"
        "saveGaleriData" -> {
          val id = norm(firstObj?.optString("id"))
          val cap = norm(firstObj?.optString("caption"))
          val tag = norm(firstObj?.optString("tag"))
          "saveGaleriData|$id|$tag|$cap"
        }
        "saveSuratData" -> {
          val id = norm(firstObj?.optString("id"))
          val no = norm(firstObj?.optString("nomorSurat"))
          val per = norm(firstObj?.optString("perihal"))
          "saveSuratData|$id|$no|$per"
        }
        "saveIzinDigital" -> {
          val id = norm(firstObj?.optString("id"))
          val nm = norm(firstObj?.optString("namaSantri"))
          val tgl = norm(firstObj?.optString("tglMulai"))
          "saveIzinDigital|$id|$nm|$tgl"
        }
        "updateIzinDigitalStatus" -> "updateIzinDigitalStatus|${norm(args.optString(0))}|${norm(args.optString(1))}"
        "saveDbData" -> {
          val dbType = norm(args.optString(0))
          val obj = args.optJSONObject(1)
          val idOrName = norm(obj?.optString("id")).ifBlank { norm(obj?.optString("nama")) }
          "saveDbData|$dbType|$idOrName"
        }
        "updateAppSettings" -> "updateAppSettings|singleton"
        else -> "$fnName|${norm(argsJson).hashCode()}"
      }
    }

    fun buildSummaryLabel(fnName: String, argsJson: String): String {
      val args = parseArgsArray(argsJson)
      val firstObj = args.optJSONObject(0)
      return when (fnName) {
        "submitAbsensi" -> {
          val type = firstObj?.optString("type").orEmpty().uppercase()
          val target = firstObj?.optString("target").orEmpty()
          if (target.isNotBlank()) "Absensi $type • $target" else "Data Absensi"
        }
        "saveFinancialData" -> {
          val cat = args.optString(1, "keuangan")
          val ket = firstObj?.optString("keterangan").orEmpty()
          if (ket.isNotBlank()) "Dana ${cat.replaceFirstChar { it.uppercase() }} • $ket" else "Transaksi Keuangan"
        }
        "deleteFinancialData" -> "Hapus Transaksi Keuangan"
        "savePengumuman" -> "Pengumuman Baru"
        "deletePengumuman" -> "Hapus Pengumuman"
        "saveGaleriData" -> "Unggah Foto Galeri"
        "deleteGaleriData" -> "Hapus Foto Galeri"
        "toggleGaleriLike" -> "Suka Foto Galeri"
        "saveSaran" -> "Kirim Kotak Saran"
        "deleteSaran" -> "Hapus Kotak Saran"
        "saveSuratData" -> {
          val perihal = firstObj?.optString("perihal").orEmpty()
          if (perihal.isNotBlank()) "Arsip Surat • $perihal" else "Simpan Arsip Surat"
        }
        "deleteSurat" -> "Hapus Arsip Surat"
        "saveDbData" -> "Simpan Database (${args.optString(0)})"
        "deleteDbData" -> "Hapus Database (${args.optString(0)})"
        "saveUserData" -> "Simpan Data User"
        "deleteUserData" -> "Hapus Data User"
        "saveWaliSantriUser" -> "Akun Wali Santri"
        "deleteWaliSantriUser" -> "Hapus Akun Wali Santri"
        "saveIzinDigital" -> {
          val nm = firstObj?.optString("namaSantri").orEmpty()
          if (nm.isNotBlank()) "Izin Digital • $nm" else "Pengajuan Izin Digital"
        }
        "updateIzinDigitalStatus" -> "Persetujuan Izin Digital"
        "deleteIzinDigital" -> "Hapus Izin Digital"
        "saveSantriTindakan" -> {
          val nm = firstObj?.optString("namaSantri").orEmpty()
          if (nm.isNotBlank()) "Tindakan Santri • $nm" else "Catat Tindakan Santri"
        }
        "saveUserProfilePhoto" -> "Foto Profil Pengguna"
        "saveDriveBackupConfig" -> "Pengaturan Cadangan Drive"
        "backupSuratPdfToDrive" -> "Cadangkan PDF Surat ke Drive"
        "updateAppSettings" -> "Perbarui Setelan Aplikasi"
        else -> "Data ($fnName)"
      }
    }
  }
}
