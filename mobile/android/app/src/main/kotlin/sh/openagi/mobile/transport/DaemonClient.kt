package sh.openagi.mobile.transport

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import sh.openagi.mobile.protocol.AnswerClarificationRequest
import sh.openagi.mobile.protocol.AnswerClarificationResult
import sh.openagi.mobile.protocol.ApprovalResult
import sh.openagi.mobile.protocol.Clarification
import sh.openagi.mobile.protocol.ConversationPage
import sh.openagi.mobile.protocol.TurnStates
import sh.openagi.mobile.protocol.CreateTaskRequest
import sh.openagi.mobile.protocol.DenyRequest
import sh.openagi.mobile.protocol.DenyResult
import sh.openagi.mobile.protocol.Enrollment
import sh.openagi.mobile.protocol.FleetActionResult
import sh.openagi.mobile.protocol.FleetAnswerRequest
import sh.openagi.mobile.protocol.FleetDismissRequest
import sh.openagi.mobile.protocol.FleetJson
import sh.openagi.mobile.protocol.FleetModeRequest
import sh.openagi.mobile.protocol.FleetMuteRequest
import sh.openagi.mobile.protocol.FleetMuteResult
import sh.openagi.mobile.protocol.FleetPushResult
import sh.openagi.mobile.protocol.FleetQuestionResult
import sh.openagi.mobile.protocol.FleetReplyRequest
import sh.openagi.mobile.protocol.FleetSendRequest
import sh.openagi.mobile.protocol.FleetSendResult
import sh.openagi.mobile.protocol.FleetState
import sh.openagi.mobile.protocol.FleetThreadDetailResult
import sh.openagi.mobile.protocol.LifelogMoment
import sh.openagi.mobile.protocol.LifelogMomentsResponse
import sh.openagi.mobile.protocol.MobileSummary
import sh.openagi.mobile.protocol.PendingAction
import sh.openagi.mobile.protocol.PendingActionsResponse
import sh.openagi.mobile.protocol.ProtocolJson
import sh.openagi.mobile.protocol.SendMessageRequest
import sh.openagi.mobile.protocol.Task
import sh.openagi.mobile.protocol.TasksListResponse
import sh.openagi.mobile.protocol.UpdateTaskRequest
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.concurrent.TimeUnit

// nodeId is validated upstream against ^[a-zA-Z0-9:_-]{1,240}$ and cannot carry
// a quote or backslash, but `name` is a free-text device name the user typed —
// hand-interpolating it into a JSON string literal would let a name like
// `","platform":"x` smuggle a duplicate key into the request. Routing it
// through the serializer instead means it is escaped the same way any other
// string field is.
@Serializable
private data class EnrollRequest(
    val code: String,
    val platform: String = "mobile",
    val nodeId: String,
    val nodeToken: String,
    val name: String,
)

sealed class DaemonException(message: String) : Exception(message) {
    class UnreachableHost(host: String) : DaemonException("a phone cannot reach $host")
    class Unauthorized : DaemonException("the node credential was refused")
    class NotFound : DaemonException("the daemon does not know that id")
    class Conflict : DaemonException("the daemon has already moved on")
    class Server(val code: Int) : DaemonException("the daemon returned $code")
    class MainUnavailable(val pairingRequired: Boolean) : DaemonException("the worker cannot reach the main workspace")
    class Malformed : DaemonException("the daemon returned something unreadable")
    // The fleet supervisor's routes are missing (an older daemon: 404) or the
    // daemon runs without a supervisor (503). Not a failure of the call so
    // much as a feature this daemon does not have.
    class Unavailable : DaemonException("the daemon has no fleet supervisor")
    // The network itself failed: no connection, a timeout, DNS, TLS. Carries the
    // cause for diagnosis, and never the token — DaemonException's message is
    // built from the host and status only. `cause` overrides Throwable.cause
    // (narrowed to non-null IOException); Kotlin requires the `override`
    // keyword here or this fails to compile as "hides member of supertype".
    class Transport(override val cause: java.io.IOException) : DaemonException("the daemon could not be reached: ${cause.message}")
}

sealed class SummaryResponse {
    object Unchanged : SummaryResponse()
    data class Fresh(val summary: MobileSummary, val etag: String?) : SummaryResponse()
}

class DaemonClient(
    private val server: String,
    private val nodeId: String,
    private val token: String,
    private val client: OkHttpClient = defaultClient,
    private val enforceAllowlist: Boolean = true,
) {
    internal fun belongsTo(credentials: sh.openagi.mobile.store.Credentials): Boolean =
        server == credentials.server && nodeId == credentials.nodeId && token == credentials.token

    // SSE reads can legitimately go 15+ seconds between bytes — PROTOCOL.md
    // §7's own ": ping" cadence is every 15s, and a chat reply can think for
    // longer than that between deltas. `client`'s ordinary read timeout
    // (12s on defaultClient) exists for normal request/response calls and
    // would otherwise fire spuriously mid-stream. Only the two streaming
    // calls below use this; every other method keeps `client` unchanged.
    private val streamingClient: OkHttpClient by lazy {
        client.newBuilder().readTimeout(0, TimeUnit.MILLISECONDS).build()
    }

    // A fleet scan walks every coding thread and PR (up to ~100s), and an
    // answer or a proposed nudge can wait on a live relay to the agent (up to
    // ~190s). Only those calls use these; the 12s default stays for the rest.
    private val scanClient: OkHttpClient by lazy {
        client.newBuilder().readTimeout(120, TimeUnit.SECONDS).build()
    }
    private val relayClient: OkHttpClient by lazy {
        // Main may wait 300s for the coding Mac; leave time for the daemon
        // to serialize the confirmed result before this phone gives up.
        client.newBuilder().readTimeout(340, TimeUnit.SECONDS).build()
    }

    suspend fun summary(ifNoneMatch: String?): SummaryResponse = withContext(Dispatchers.IO) {
        val builder = authorized("/mobile/summary").get()
        if (ifNoneMatch != null) builder.header("If-None-Match", ifNoneMatch)
        try {
            client.newCall(builder.build()).execute().use { response ->
                ensureOk(response)
                if (response.code == 304) return@withContext SummaryResponse.Unchanged
                val body = response.body?.string() ?: throw DaemonException.Malformed()
                val summary = try {
                    ProtocolJson.json.decodeFromString(MobileSummary.serializer(), body)
                } catch (error: Exception) {
                    throw DaemonException.Malformed()
                }
                SummaryResponse.Fresh(summary, response.header("ETag"))
            }
        } catch (io: java.io.IOException) {
            throw DaemonException.Transport(io)
        }
    }

    suspend fun complete(taskId: String) = post("/tasks/$taskId/complete", """{"completedVia":"mobile"}""")

    // ─── Tasks (FEATURES.md "Tasks": the full manager, not a filtered view) ──

    suspend fun tasks(queue: String = "user", bucket: String? = null, status: String? = null, limit: Int? = null): List<Task> {
        val query = buildMap {
            put("queue", queue)
            bucket?.let { put("bucket", it) }
            status?.let { put("status", it) }
            limit?.let { put("limit", it.toString()) }
        }
        return getJson("/tasks", query, TasksListResponse.serializer()).tasks
    }

    suspend fun createTask(request: CreateTaskRequest): Task =
        postJson("/tasks", CreateTaskRequest.serializer(), request, Task.serializer())

    suspend fun getTask(id: String): Task = getJson("/tasks/$id", emptyMap(), Task.serializer())

    suspend fun updateTask(id: String, request: UpdateTaskRequest): Task =
        patchJson("/tasks/$id", JsonObject.serializer(), request.patchBody(), Task.serializer())

    // Completing via /tasks/:id/complete returns the full updated task, unlike
    // the bare complete() above (kept as-is: RefreshCoordinator's outbound
    // queue only ever needs to know the call succeeded, not the result).
    suspend fun completeTask(taskId: String): Task = withContext(Dispatchers.IO) {
        val request = authorized("/tasks/$taskId/complete")
            .post("""{"completedVia":"mobile"}""".toRequestBody(JSON))
            .build()
        decode(execute(request), Task.serializer())
    }

    suspend fun deleteTask(id: String): Boolean = withContext(Dispatchers.IO) {
        val request = authorized("/tasks/$id").delete().build()
        try {
            client.newCall(request).execute().use { response ->
                // The daemon's own 404 here already means "not found" (it
                // returns { ok: false, id } with a 404 status), so ensureOk's
                // usual NotFound mapping is exactly right — no separate body
                // parse needed for the failure case.
                ensureOk(response)
                true
            }
        } catch (io: java.io.IOException) {
            throw DaemonException.Transport(io)
        }
    }

    // ─── Pending actions (FEATURES.md "Inbox": approvals) ────────────────────

    suspend fun pendingActions(status: String? = "pending"): List<PendingAction> {
        val query = if (status != null) mapOf("status" to status) else emptyMap()
        return getJson("/pending-actions", query, PendingActionsResponse.serializer()).actions
    }

    // Not routed through execute()/decode(): the daemon returns 400 (not just
    // 200) with a legitimate `{ok:false, error:"..."}` body when the approved
    // tool itself failed to run — src/hosted-interface.js's approve handler
    // returns `invokeResult.ok ? 200 : 400`. Discarding that body on 400 the
    // way ensureOk normally would means the Inbox could only ever say "the
    // daemon returned 400" instead of the tool's real failure reason.
    suspend fun approveAction(id: String): ApprovalResult = withContext(Dispatchers.IO) {
        val request = authorized("/pending-actions/$id/approve").post("".toRequestBody(JSON)).build()
        try {
            client.newCall(request).execute().use { response ->
                if (response.code != 400) ensureOk(response)
                decode(response.body?.string() ?: throw DaemonException.Malformed(), ApprovalResult.serializer())
            }
        } catch (io: java.io.IOException) {
            throw DaemonException.Transport(io)
        }
    }

    suspend fun denyAction(id: String, reason: String? = null): DenyResult =
        postJson("/pending-actions/$id/deny", DenyRequest.serializer(), DenyRequest(reason), DenyResult.serializer())

    // ─── Clarifications (FEATURES.md "Inbox": questions the agent has asked) ─

    suspend fun clarifications(status: String? = "pending"): List<Clarification> {
        val query = if (status != null) mapOf("status" to status) else emptyMap()
        // Unlike every other list route here, this one's body is a bare JSON
        // array, not an {"...": [...]} envelope — see src/clarification-store.js.
        return getJsonList("/tasks/clarifications", query, Clarification.serializer())
    }

    // The daemon only accepts one of ClarificationAnswer's four literal
    // values and 400s (DaemonException.Server(400)) on anything else.
    suspend fun answerClarification(id: String, answer: String): AnswerClarificationResult =
        postJson(
            "/tasks/clarifications/$id/answer",
            AnswerClarificationRequest.serializer(),
            AnswerClarificationRequest(answer),
            AnswerClarificationResult.serializer(),
        )

    // ─── Chat (FEATURES.md "Chat": POST /message, streamed) ──────────────────

    // A cold Flow, not suspend: each collection opens its own connection and
    // reads frames as streamLocalMessage (src/hosted-interface.js) writes
    // them — status/session/heartbeat/delta/final/failure — until the daemon
    // closes the stream. `Accept: text/event-stream` is what selects this
    // richer streaming reply over the plain single-JSON-object response the
    // same route gives a caller that doesn't ask for it.
    fun sendMessageStream(text: String, from: String? = null, sessionId: String? = null, thread: String? = null, requestId: String? = null): Flow<SseFrame> {
        val body = ProtocolJson.json.encodeToString(SendMessageRequest.serializer(), SendMessageRequest(text, from, sessionId, thread, requestId))
        val request = authorized("/message")
            .header("Accept", "text/event-stream")
            .post(body.toRequestBody(JSON))
            .build()
        return streamingClient.streamSse(request)
    }

    // One page of a shared thread, oldest first (PROTOCOL.md §3.1). The
    // newest page when `before` is null; pass the last page's nextBefore to
    // walk back. The thread name is one of two fixed words, never user text.
    suspend fun conversationMessages(thread: String, before: String? = null, limit: Int? = null): ConversationPage {
        require(thread == "agent" || thread == "supervisor") { "unknown thread" }
        val query = buildMap {
            before?.let { put("before", it) }
            limit?.let { put("limit", it.toString()) }
        }
        return getJson("/conversations/$thread/messages", query, ConversationPage.serializer())
    }

    // What main knows about up to 50 of this phone's turns, by id, so a send
    // whose answer was lost is only sent again when main never took it.
    // NotFound (owner) or Unauthorized (a phone) is a main older than the route.
    suspend fun conversationTurns(thread: String, requestIds: List<String>, conversationId: String? = null): TurnStates {
        require(thread == "agent" || thread == "supervisor") { "unknown thread" }
        require(requestIds.size in 1..50 && requestIds.none { it.isBlank() || ',' in it }) { "1 to 50 turn ids" }
        val query = buildMap {
            put("ids", requestIds.joinToString(","))
            conversationId?.let { put("conversationId", it) }
        }
        return getJson("/conversations/$thread/turns", query, TurnStates.serializer())
    }

    // ─── Lifelog (PROTOCOL.md §3.2: GET /lifelog/moments, read-only) ─────────

    suspend fun lifelogMoments(date: java.time.LocalDate? = null, query: String? = null, limit: Int? = null): List<LifelogMoment> {
        val params = buildMap {
            date?.let { put("date", it.toString()) }
            query?.trim()?.takeIf { it.isNotEmpty() }?.let { put("query", it) }
            limit?.let { put("limit", it.toString()) }
        }
        return getJson("/lifelog/moments", params, LifelogMomentsResponse.serializer()).moments
    }

    // ─── Fleet supervisor (FEATURES.md "Supervisor": /fleet/api/*) ───────────

    suspend fun fleetState(): FleetState =
        fleetCall(authorized("/fleet/api/state").get().build(), client, FleetState.serializer(), missingMeansUnavailable = true)

    // No body: the route reads none, and an empty POST matches approveAction.
    suspend fun fleetScan(): FleetState =
        fleetCall(authorized("/fleet/api/scan").post("".toRequestBody(JSON)).build(), scanClient, FleetState.serializer(), missingMeansUnavailable = true)

    suspend fun fleetSetMode(mode: String): FleetState {
        val body = ProtocolJson.json.encodeToString(FleetModeRequest.serializer(), FleetModeRequest(mode))
        val request = authorized("/fleet/api/mode").post(body.toRequestBody(JSON)).build()
        return fleetCall(request, client, FleetState.serializer(), missingMeansUnavailable = true)
    }

    // The answer must be one of the question's own options; 409 means it was
    // already closed elsewhere, 404 that it is gone.
    suspend fun fleetAnswer(id: String, answer: String): FleetQuestionResult {
        val body = ProtocolJson.json.encodeToString(FleetAnswerRequest.serializer(), FleetAnswerRequest(answer))
        val request = authorized("/fleet/api/questions/$id").post(body.toRequestBody(JSON)).build()
        return fleetCall(request, relayClient, FleetQuestionResult.serializer(), missingMeansUnavailable = false)
    }

    // Free text to a question whose canReply is true: the hub types it into
    // the question's chat and closes the question once it is sent or queued.
    // The same long wait as an answer.
    suspend fun fleetReply(id: String, reply: String): FleetQuestionResult {
        val body = ProtocolJson.json.encodeToString(FleetReplyRequest.serializer(), FleetReplyRequest(reply))
        val request = authorized("/fleet/api/questions/$id").post(body.toRequestBody(JSON)).build()
        return fleetCall(request, relayClient, FleetQuestionResult.serializer(), missingMeansUnavailable = false)
    }

    // The owner's own words to one thread, no question attached. 404 here is
    // a hub without the route (every hub with it answers a bad key with 400),
    // so it reads as Unauthorized: the same "update the hub" as a phone the
    // route is not yet open to.
    suspend fun fleetSendMessage(threadKey: String, message: String): FleetSendResult {
        if (!THREAD_KEY.matches(threadKey)) throw DaemonException.NotFound()
        val body = ProtocolJson.json.encodeToString(FleetSendRequest.serializer(), FleetSendRequest(threadKey, message))
        val request = authorized("/fleet/api/send").post(body.toRequestBody(JSON)).build()
        return try {
            fleetCall(request, relayClient, FleetSendResult.serializer(), missingMeansUnavailable = false)
        } catch (missing: DaemonException.NotFound) {
            throw DaemonException.Unauthorized()
        }
    }

    suspend fun fleetDismiss(id: String): FleetQuestionResult {
        val body = ProtocolJson.json.encodeToString(FleetDismissRequest.serializer(), FleetDismissRequest())
        val request = authorized("/fleet/api/questions/$id").post(body.toRequestBody(JSON)).build()
        return fleetCall(request, client, FleetQuestionResult.serializer(), missingMeansUnavailable = false)
    }

    // Propose mode only; the daemon answers 409 for anything not "proposed".
    suspend fun fleetSendAction(id: String): FleetActionResult =
        fleetCall(authorized("/fleet/api/actions/$id/send").post("".toRequestBody(JSON)).build(), relayClient, FleetActionResult.serializer(), missingMeansUnavailable = false)

    // One thread expanded. 404: not in the last scan (or a daemon from before
    // this route), which the sheet treats as "show the row as it is".
    suspend fun fleetThread(key: String): FleetThreadDetailResult =
        fleetCall(authorized(threadPath(key)).get().build(), client, FleetThreadDetailResult.serializer(), missingMeansUnavailable = false)

    // The owner's Push now: the planned nudge goes out at once, by the same
    // relay as an answer, so the same long wait. A refusal is a 200 with a
    // blocked delivery.
    suspend fun fleetPush(key: String): FleetPushResult =
        fleetCall(authorized(threadPath(key) + "/push").post("".toRequestBody(JSON)).build(), relayClient, FleetPushResult.serializer(), missingMeansUnavailable = false)

    suspend fun fleetMute(key: String, hours: Int = 24): FleetMuteResult {
        val body = ProtocolJson.json.encodeToString(FleetMuteRequest.serializer(), FleetMuteRequest(hours))
        return fleetCall(authorized(threadPath(key) + "/mute").post(body.toRequestBody(JSON)).build(), client, FleetMuteResult.serializer(), missingMeansUnavailable = false)
    }

    suspend fun fleetUnmute(key: String): FleetMuteResult =
        fleetCall(authorized(threadPath(key) + "/unmute").post("".toRequestBody(JSON)).build(), client, FleetMuteResult.serializer(), missingMeansUnavailable = false)

    // "conductor:d1dbe71a" goes as it is: the daemon and the phone allowlist
    // take a raw colon. A key outside that shape (never one the daemon
    // sends) is refused here rather than sent as a path it would 404 on.
    private fun threadPath(key: String): String {
        if (!THREAD_KEY.matches(key)) throw DaemonException.NotFound()
        return "/fleet/api/threads/$key"
    }

    // 503 is always "no supervisor on this daemon". 404 means the same on the
    // routes every daemon with a supervisor has (state, scan, mode), but on a
    // question or action it means that one item is gone, so it stays NotFound.
    private suspend fun <T> fleetCall(
        request: Request,
        http: OkHttpClient,
        serializer: KSerializer<T>,
        missingMeansUnavailable: Boolean,
    ): T = withContext(Dispatchers.IO) {
        val body = try {
            http.newCall(request).execute().use { response ->
                when (response.code) {
                    503 -> throw DaemonException.Unavailable()
                    404 -> throw if (missingMeansUnavailable) DaemonException.Unavailable() else DaemonException.NotFound()
                    else -> ensureOk(response)
                }
                response.body?.string() ?: throw DaemonException.Malformed()
            }
        } catch (io: java.io.IOException) {
            throw DaemonException.Transport(io)
        }
        try {
            FleetJson.json.decodeFromString(serializer, body)
        } catch (error: Exception) {
            throw DaemonException.Malformed()
        }
    }

    // ─── Background events (PROTOCOL.md §7: GET /events) ─────────────────────

    // Long-lived, reconnected by the caller (EventStream) with backoff — this
    // is one connection attempt's worth of frames.
    fun events(): Flow<SseFrame> {
        val request = authorized("/events").header("Accept", "text/event-stream").get().build()
        return streamingClient.streamSse(request)
    }

    private suspend fun <T> getJson(path: String, query: Map<String, String>, serializer: KSerializer<T>): T =
        withContext(Dispatchers.IO) {
            val request = authorized(path, query).get().build()
            decode(execute(request), serializer)
        }

    private suspend fun <T> getJsonList(path: String, query: Map<String, String>, elementSerializer: KSerializer<T>): List<T> =
        withContext(Dispatchers.IO) {
            val request = authorized(path, query).get().build()
            decode(execute(request), ListSerializer(elementSerializer))
        }

    private suspend fun <B, T> postJson(path: String, bodySerializer: KSerializer<B>, body: B, resultSerializer: KSerializer<T>): T =
        withContext(Dispatchers.IO) {
            val requestBody = ProtocolJson.json.encodeToString(bodySerializer, body).toRequestBody(JSON)
            val request = authorized(path).post(requestBody).build()
            decode(execute(request), resultSerializer)
        }

    private suspend fun <B, T> patchJson(path: String, bodySerializer: KSerializer<B>, body: B, resultSerializer: KSerializer<T>): T =
        withContext(Dispatchers.IO) {
            val requestBody = ProtocolJson.json.encodeToString(bodySerializer, body).toRequestBody(JSON)
            val request = authorized(path).patch(requestBody).build()
            decode(execute(request), resultSerializer)
        }

    // Executes and returns the raw body text, translating both HTTP status
    // (via ensureOk) and any IOException into a DaemonException the same way
    // summary()/post() above already do — the one difference from post() is
    // that this keeps the body instead of discarding it.
    private fun execute(request: Request): String = try {
        client.newCall(request).execute().use { response ->
            ensureOk(response)
            response.body?.string() ?: throw DaemonException.Malformed()
        }
    } catch (io: java.io.IOException) {
        throw DaemonException.Transport(io)
    }

    private fun <T> decode(body: String, serializer: KSerializer<T>): T = try {
        ProtocolJson.json.decodeFromString(serializer, body)
    } catch (error: Exception) {
        throw DaemonException.Malformed()
    }

    // role is required and must be exactly "node". The name is deliberately
    // omitted: the daemon stores the name this node enrolled with and ignores
    // anything the wire claims, so sending one could only ever disagree.
    suspend fun heartbeat() = post("/nodes/heartbeat", """{"nodeId":"$nodeId","role":"node"}""")

    suspend fun revoke() = post("/nodes/revoke", """{"nodeId":"$nodeId"}""")

    private suspend fun post(path: String, json: String) = withContext(Dispatchers.IO) {
        val request = authorized(path).post(json.toRequestBody(JSON)).build()
        // An IOException here is a dropped connection, a timeout, a DNS failure —
        // on a phone, the most likely failure of all. It must arrive as a
        // DaemonException like every other, or callers that catch DaemonException
        // miss precisely the case that happens most. iOS shipped this gap first
        // and had to add a transport case for the same reason.
        try {
            client.newCall(request).execute().use { ensureOk(it) }
        } catch (io: java.io.IOException) {
            throw DaemonException.Transport(io)
        }
        Unit
    }

    private fun authorized(path: String, query: Map<String, String> = emptyMap()): Request.Builder {
        val urlBuilder = origin().newBuilder().encodedPath(path)
        query.forEach { (key, value) -> urlBuilder.addQueryParameter(key, value) }
        return Request.Builder()
            .url(urlBuilder.build())
            .header("Authorization", "Bearer $token")
            .header("X-OpenAGI-Node-ID", nodeId)
    }

    private fun origin(): HttpUrl =
        if (enforceAllowlist) HostAllowlist.validate(server)
        else server.toHttpUrlOrNull() ?: throw DaemonException.UnreachableHost(server)

    companion object {
        private val JSON = "application/json".toMediaType()
        // The fleet thread keys the daemon routes (src/fleet/contracts.js THREAD_KEY_PATTERN).
        private val THREAD_KEY = Regex("""^(codex|claude|conductor|antigravity|paseo|workbench|coding):[A-Za-z0-9_.-]{1,120}$""")

        val defaultClient: OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(12, TimeUnit.SECONDS)
            .build()

        // Enrollment happens before any credential exists, so it is a companion
        // function and carries only the one-time code.
        suspend fun enroll(
            server: String,
            code: String,
            nodeId: String,
            nodeToken: String,
            name: String,
            client: OkHttpClient = defaultClient,
            enforceAllowlist: Boolean = true,
        ): Enrollment = withContext(Dispatchers.IO) {
            val origin = if (enforceAllowlist) HostAllowlist.validate(server)
            else server.toHttpUrlOrNull() ?: throw DaemonException.UnreachableHost(server)
            val body = ProtocolJson.json.encodeToString(
                EnrollRequest.serializer(),
                EnrollRequest(code = code, nodeId = nodeId, nodeToken = nodeToken, name = name),
            )
            val request = Request.Builder()
                .url(origin.newBuilder().encodedPath("/nodes/enroll/exchange").build())
                .post(body.toRequestBody(JSON))
                .build()
            try {
                client.newCall(request).execute().use { response ->
                    when (response.code) {
                        200 -> ProtocolJson.json.decodeFromString(
                            Enrollment.serializer(),
                            response.body?.string() ?: throw DaemonException.Malformed()
                        )
                        401, 403, 429 -> throw DaemonException.Unauthorized()
                        409 -> throw DaemonException.Conflict()
                        else -> throw DaemonException.Server(response.code)
                    }
                }
            } catch (io: java.io.IOException) {
                throw DaemonException.Transport(io)
            }
        }

        // Named ensureOk, not check: kotlin.check already means something else,
        // and a shadowed stdlib name is a bug waiting to be misread.
        internal fun ensureOk(response: Response) {
            if (response.code == 502 || response.code == 508) {
                val error = runCatching { ProtocolJson.json.parseToJsonElement(response.peekBody(4096).string()).jsonObject["error"]?.jsonPrimitive?.content }.getOrNull()
                if (error in setOf("main-pairing-required", "main-unavailable", "main-routing-loop")) {
                    throw DaemonException.MainUnavailable(error == "main-pairing-required")
                }
            }
            when (response.code) {
                in 200..299, 304 -> Unit
                401, 403 -> throw DaemonException.Unauthorized()
                404 -> throw DaemonException.NotFound()
                409 -> throw DaemonException.Conflict()
                else -> throw DaemonException.Server(response.code)
            }
        }
    }
}
