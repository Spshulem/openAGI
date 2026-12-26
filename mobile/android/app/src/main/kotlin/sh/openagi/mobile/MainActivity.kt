package sh.openagi.mobile

import sh.openagi.mobile.embedded.EmbeddedAgent
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.core.content.ContextCompat
import sh.openagi.mobile.protocol.ConversationUpdated
import sh.openagi.mobile.protocol.PairingPayload
import sh.openagi.mobile.protocol.ProtocolJson
import sh.openagi.mobile.store.AlertPrefs
import sh.openagi.mobile.store.ChatHistoryStore
import sh.openagi.mobile.store.Credentials
import sh.openagi.mobile.sync.fetchInboxBadgeCount
import sh.openagi.mobile.transport.DaemonClient
import sh.openagi.mobile.transport.EventStream
import sh.openagi.mobile.ui.ChatScreen
import sh.openagi.mobile.ui.ChatConversationState
import sh.openagi.mobile.ui.SharedThreadSupport
import sh.openagi.mobile.ui.InboxScreen
import sh.openagi.mobile.ui.LifelogScreen
import sh.openagi.mobile.ui.OnboardingScreen
import sh.openagi.mobile.ui.SettingsScreen
import sh.openagi.mobile.ui.SupervisorFormat
import sh.openagi.mobile.ui.SupervisorScreen
import sh.openagi.mobile.ui.TasksScreen
import sh.openagi.mobile.ui.TodayScreen
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import sh.openagi.mobile.sync.SupervisorAlertService
import sh.openagi.mobile.sync.SupervisorNotifier
import sh.openagi.mobile.sync.forgetPairing
import sh.openagi.mobile.ui.components.SwitchDaemonDialog
import sh.openagi.mobile.ui.components.AppTab
import sh.openagi.mobile.ui.components.AdaptiveAppScaffold
import sh.openagi.mobile.ui.components.FoldSafeSinglePane
import sh.openagi.mobile.ui.components.FoldAwareApp

// Events on GET /events that mean "a surface other than Chat might now be
// stale" — PROTOCOL.md §7's table of what a mobile client reacts to.
// clarification-resolved is the only event a "No" or a dismiss from another
// client produces; without it the answered question stays actionable here.
internal val REFRESH_TRIGGERING_EVENTS = setOf(
    "hello",
    "fleet",
    "outreach",
    "outreach-resolved",
    "task-updated",
    "task-auto-changed",
    "pending-action",
    "pending-action-resolved",
    "clarification-created",
    "clarification-resolved",
)
internal val INBOX_AFFECTING_EVENTS =
    setOf("hello", "pending-action", "pending-action-resolved", "clarification-created", "clarification-resolved")

// A shared chat thread has a new stored message (PROTOCOL.md §3.1). Returns
// which thread, or null for any other frame or an unreadable one.
internal const val CONVERSATION_UPDATED_EVENT = "conversation.updated"
internal fun updatedConversationThread(event: String?, data: String): String? {
    if (event != CONVERSATION_UPDATED_EVENT) return null
    return runCatching { ProtocolJson.json.decodeFromString(ConversationUpdated.serializer(), data).thread }.getOrNull()
}

@OptIn(ExperimentalLayoutApi::class)
class MainActivity : ComponentActivity() {
    // Plain mutableStateOf held on the Activity, not inside setContent's
    // composition: a deep-link tap while the app is already open arrives via
    // onNewIntent, not onCreate, and must still be able to update what
    // PairingScreen shows.
    private val credentialsState = mutableStateOf<Credentials?>(null)
    private val pendingPairingState = mutableStateOf<PairingPayload?>(null)

    // Bumped in onResume AND on any live SSE event that could affect what a
    // screen is showing — a LaunchedEffect keyed on Unit alone would only
    // ever refresh once for a composable's lifetime.
    private val resumeSignalState = mutableIntStateOf(0)
    private val inboxBadgeState = mutableIntStateOf(0)
    private val streamAttachedState = mutableStateOf(false)

    // A tap on a supervisor notification names the tab to open. Held here for
    // the same reason as pendingPairingState: with the app already open, the
    // tap arrives via onNewIntent, outside any composition.
    private val pendingTabState = mutableStateOf<AppTab?>(null)
    private val pendingThreadState = mutableStateOf<String?>(null)

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) SupervisorAlertService.startIfEnabled(this, paired = credentialsState.value?.isEmbedded == false)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        credentialsState.value = Credentials.load(this)
        pendingPairingState.value = intent?.data?.let { PairingPayload.from(it) }
        // A pair link is single-use. Left on the Activity's intent, singleTask
        // hands it back on every later relaunch from the launcher or recents,
        // re-raising the switch prompt for a code the daemon already spent.
        intent?.data = null
        // Only on a fresh start: a restored Activity keeps its original
        // intent, and the notification tapped long ago must not override the
        // tab the person has since moved to.
        if (savedInstanceState == null) takeAlertTab(intent)

        setContent {
            // Folding, unfolding, or rotating the phone is handled in place
            // (configChanges in the manifest); rememberSaveable still keeps
            // the tab if Android recreates the Activity for another reason.
            var selectedTab by rememberSaveable { mutableStateOf(AppTab.TODAY) }
            var localStarting by remember { mutableStateOf(false) }
            var localError by remember { mutableStateOf<String?>(null) }
            val supervisorChatOpen = rememberSaveable { mutableStateOf(false) }
            // Lifelog opens from Today; six tabs leave no room for a seventh.
            var lifelogOpen by rememberSaveable { mutableStateOf(false) }
            var replaySetup by rememberSaveable { mutableStateOf(false) }
            val credentials = credentialsState.value
            val pendingPairing = pendingPairingState.value
            val resumeSignal = resumeSignalState.intValue
            val inboxBadge = inboxBadgeState.intValue
            // Outlives the paired branch on purpose: the switch tears that
            // branch down mid-flight, and a scope tied to it would be
            // cancelled before the forget finished.
            val switchScope = rememberCoroutineScope()

            fun usePhone() {
                if (localStarting) return
                localStarting = true
                localError = null
                switchScope.launch {
                    try {
                        val local = EmbeddedAgent.start(this@MainActivity, credentialsState.value, activate = false)
                        sh.openagi.mobile.sync.activateWorkspace(this@MainActivity, local)
                        credentialsState.value = local
                        replaySetup = false
                        selectedTab = AppTab.CHAT
                    } catch (_: LinkageError) {
                        localError = "This build couldn't load the phone agent. Your server pairing and phone data are kept. Update OpenAGI and try again."
                    } catch (_: Exception) {
                        localError = "Couldn't start the phone agent. Your server pairing and phone data are kept. Close and reopen OpenAGI, then try again."
                    } finally { localStarting = false }
                }
            }
            LaunchedEffect(Unit) {
                if (credentialsState.value?.isEmbedded == true) usePhone()
            }

            FoldAwareApp(this) {
                if (credentials == null || replaySetup) {
                    FoldSafeSinglePane {
                        OnboardingScreen(
                            context = this@MainActivity,
                            prefill = pendingPairing,
                            onPaired = {
                                credentialsState.value = Credentials.load(this@MainActivity)
                                replaySetup = false
                                // Spent. Left set, it would reach the paired branch
                                // below as an incoming link and immediately offer to
                                // switch away from the pairing it just made.
                                pendingPairingState.value = null
                            },
                            onClose = if (credentials != null) ({ replaySetup = false }) else null,
                            onUsePhone = { usePhone() },
                            localStarting = localStarting,
                            localError = localError,
                        )
                    }
                } else {
                    val conversationScope = rememberCoroutineScope()
                    // Both are the daemon's shared threads, the same ones every
                    // paired phone and G2 talks in; the files are offline caches.
                    val threadSupport = remember(credentials) { SharedThreadSupport() }
                    // Composer drafts are saveable, so a half-typed message
                    // survives Android recreating the Activity; the
                    // conversation states below are rebuilt then.
                    val chatDraft = rememberSaveable(credentials.nodeId) { mutableStateOf("") }
                    val supervisorDraft = rememberSaveable(credentials.nodeId) { mutableStateOf("") }
                    val chatConversation = remember(credentials) {
                        ChatConversationState(
                            conversationScope, ChatHistoryStore(Credentials.workspaceDirectory(this@MainActivity, credentials), "chat"), credentials.nodeId, thread = "agent", threadSupport = threadSupport,
                            draft = chatDraft,
                        )
                    }
                    val supervisorConversation = remember(credentials) {
                        ChatConversationState(
                            conversationScope, ChatHistoryStore(Credentials.workspaceDirectory(this@MainActivity, credentials), "supervisor"), credentials.nodeId, thread = SupervisorFormat.THREAD,
                            legacySessionKey = SupervisorFormat.LEGACY_SESSION_ID, threadSupport = threadSupport, draft = supervisorDraft,
                        )
                    }
                    // One background SSE connection for the life of this
                    // pairing, reconnected with backoff by EventStream. This
                    // is what makes Inbox's badge and the other tabs feel
                    // live rather than polled (FEATURES.md's Chat section).
                    LaunchedEffect(credentials) {
                        val client = DaemonClient(credentials.server, credentials.nodeId, credentials.token)
                        inboxBadgeState.intValue = runCatching { fetchInboxBadgeCount(client) }.getOrDefault(inboxBadgeState.intValue)
                        EventStream(client, onAttachedChange = { streamAttachedState.value = it }).connect().collect { frame ->
                            if (frame.event in REFRESH_TRIGGERING_EVENTS) {
                                resumeSignalState.intValue += 1
                            }
                            if (frame.event in INBOX_AFFECTING_EVENTS) {
                                inboxBadgeState.intValue = runCatching { fetchInboxBadgeCount(client) }.getOrDefault(inboxBadgeState.intValue)
                            }
                            // Every (re)connect opens with hello: reload both
                            // threads, catching up on anything missed while
                            // offline or a history load that failed then.
                            if (frame.event == "hello") {
                                chatConversation.requestRefresh(client)
                                supervisorConversation.requestRefresh(client)
                            }
                            when (updatedConversationThread(frame.event, frame.data)) {
                                chatConversation.thread -> chatConversation.requestRefresh(client)
                                supervisorConversation.thread -> supervisorConversation.requestRefresh(client)
                            }
                        }
                    }
                    // Once per pairing: the app opened already paired, or a
                    // pairing just completed.
                    LaunchedEffect(credentials) { if (!credentials.isEmbedded) startSupervisorAlerts() }
                    // Opened from a supervisor notification: show the
                    // questions themselves, not a chat left open over them.
                    val pendingTab = pendingTabState.value
                    LaunchedEffect(pendingTab) {
                        if (pendingTab != null) {
                            selectedTab = pendingTab
                            if (pendingTab == AppTab.SUPERVISOR) supervisorChatOpen.value = false
                            pendingTabState.value = null
                        }
                    }
                    LaunchedEffect(credentials) {
                        val client = DaemonClient(credentials.server, credentials.nodeId, credentials.token)
                        while (true) {
                            runCatching { client.heartbeat() }
                            delay(30_000L)
                        }
                    }

                    if (localStarting || localError != null) {
                        AlertDialog(onDismissRequest = { if (!localStarting) localError = null },
                            title = { Text(if (localStarting) "Starting phone agent" else "Phone agent needs attention") },
                            text = { if (localStarting) CircularProgressIndicator() else Text(localError.orEmpty()) },
                            confirmButton = { if (!localStarting) TextButton(onClick = { localError = null }) { Text("Done") } })
                    }
                    AdaptiveAppScaffold(
                        selected = selectedTab,
                        inboxBadgeCount = inboxBadge,
                        supervisorChatOpen = supervisorChatOpen.value,
                        onSelect = { selectedTab = it },
                        supportingPane = {
                            ChatScreen(
                                context = this@MainActivity, credentials = credentials,
                                streamAttached = streamAttachedState.value,
                                conversationState = chatConversation,
                            )
                        },
                    ) { _ ->
                        when (selectedTab) {
                            AppTab.TODAY -> if (lifelogOpen) {
                                LifelogScreen(credentials = credentials, onBack = { lifelogOpen = false })
                            } else {
                                TodayScreen(
                                    context = this@MainActivity,
                                    credentials = credentials,
                                    resumeSignal = resumeSignal,
                                    onOpenInbox = { selectedTab = AppTab.INBOX },
                                    onOpenLifelog = { lifelogOpen = true },
                                )
                            }
                            AppTab.TASKS -> TasksScreen(context = this@MainActivity, credentials = credentials, resumeSignal = resumeSignal)
                            AppTab.INBOX -> InboxScreen(
                                context = this@MainActivity,
                                credentials = credentials,
                                resumeSignal = resumeSignal,
                                onBadgeCountChanged = { inboxBadgeState.intValue = it },
                            )
                            AppTab.CHAT -> ChatScreen(context = this@MainActivity, credentials = credentials, streamAttached = streamAttachedState.value, conversationState = chatConversation)
                            AppTab.SUPERVISOR -> SupervisorScreen(
                                context = this@MainActivity,
                                credentials = credentials,
                                resumeSignal = resumeSignal,
                                streamAttached = streamAttachedState.value,
                                chatConversationState = supervisorConversation,
                                chatOpenState = supervisorChatOpen,
                                showChatInline = false,
                                requestedThreadKey = pendingThreadState.value,
                                onThreadRequestConsumed = { pendingThreadState.value = null },
                            )
                            AppTab.SETTINGS -> SettingsScreen(
                                context = this@MainActivity,
                                credentials = credentials,
                                onRevoked = { credentialsState.value = null },
                                onUsePhone = { usePhone() },
                                onUseServer = {
                                    switchScope.launch {
                                        try {
                                            val backup = EmbeddedAgent.serverBackup(this@MainActivity)
                                            sh.openagi.mobile.sync.activateWorkspace(this@MainActivity, backup)
                                            credentialsState.value = backup
                                        } catch (_: Exception) {
                                            localError = "Couldn't switch workspaces. Try again when device storage is available."
                                        }
                                    }
                                },
                                onRestartSetup = { replaySetup = true },
                            )
                        }
                    }

                    // A pairing link that arrives while already paired used to
                    // be dropped silently: the phone stayed on the old daemon,
                    // the new code went unspent, and the app looked "connected
                    // but empty" — which is exactly how a phone paired to a
                    // scratch daemon could never be moved to the real one. Ask,
                    // naming both machines. Switching leaves the link set, so
                    // the pairing screen that follows is already filled in and
                    // the person still reviews the address and taps Pair.
                    val alreadyOnThisDaemon = pendingPairing != null &&
                        PairingPayload.namesSameDaemon(credentials.server, pendingPairing.serverUrl)
                    LaunchedEffect(alreadyOnThisDaemon) {
                        if (alreadyOnThisDaemon) pendingPairingState.value = null
                    }
                    if (pendingPairing != null && !alreadyOnThisDaemon) {
                        SwitchDaemonDialog(
                            currentServer = credentials.server,
                            incomingServer = pendingPairing.serverUrl,
                            onSwitch = {
                                switchScope.launch {
                                    try {
                                        forgetPairing(this@MainActivity, credentials)
                                        credentialsState.value = null
                                    } catch (error: Exception) {
                                        if (error is kotlinx.coroutines.CancellationException) throw error
                                        android.widget.Toast.makeText(this@MainActivity,
                                            "Couldn't forget the previous pairing securely. Please try again.",
                                            android.widget.Toast.LENGTH_LONG).show()
                                    }
                                }
                            },
                            onCancel = { pendingPairingState.value = null },
                        )
                    }
                }
            }
        }
    }

    // singleTask launch mode means a second tap on the openagi://pair link
    // while the app is already in the foreground arrives here, not onCreate.
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        pendingPairingState.value = intent.data?.let { PairingPayload.from(it) }
        intent.data = null
        takeAlertTab(intent)
    }

    override fun onResume() {
        super.onResume()
        // A locked/unavailable Keystore during startup is not a revocation.
        // Retry the existing credential when the person returns/unlocks.
        if (credentialsState.value == null) credentialsState.value = Credentials.load(this)
        resumeSignalState.intValue += 1
        // Also how alerts come back after notifications were turned on in
        // system settings, or the service was stopped from the task manager.
        if (credentialsState.value?.isEmbedded == true) EmbeddedAgent.reconnect()
        else SupervisorAlertService.startIfEnabled(this, paired = credentialsState.value != null)
    }

    // Consumed once, like the pair link above: left on the intent, a later
    // relaunch from recents would jump back to Supervisor.
    private fun takeAlertTab(intent: Intent?) {
        if (intent == null) return
        if (intent.getStringExtra(SupervisorNotifier.EXTRA_TAB) == SupervisorNotifier.TAB_SUPERVISOR ||
            intent.hasExtra(SupervisorNotifier.EXTRA_QUESTION_ID) || intent.hasExtra(SupervisorNotifier.EXTRA_THREAD_KEY)
        ) {
            pendingTabState.value = AppTab.SUPERVISOR
            pendingThreadState.value = intent.getStringExtra(SupervisorNotifier.EXTRA_THREAD_KEY)
        } else if (intent.getStringExtra(SupervisorNotifier.EXTRA_TAB) == SupervisorNotifier.TAB_INBOX) {
            // An approval notification, or the result that replaced one.
            pendingTabState.value = AppTab.INBOX
        }
        intent.removeExtra(SupervisorNotifier.EXTRA_TAB)
        intent.removeExtra(SupervisorNotifier.EXTRA_QUESTION_ID)
        intent.removeExtra(SupervisorNotifier.EXTRA_ACTION_ID)
        intent.removeExtra(SupervisorNotifier.EXTRA_THREAD_KEY)
    }

    // Asks for the notification permission once, ever: someone who said no is
    // not asked again on every launch, and Settings' switch leads them to the
    // system page instead.
    private fun startSupervisorAlerts() {
        SupervisorNotifier.ensureChannels(this)
        val needsGrant = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        if (needsGrant && !AlertPrefs.notificationPermissionAsked(this)) {
            AlertPrefs.setNotificationPermissionAsked(this)
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        SupervisorAlertService.startIfEnabled(this, paired = true)
    }
}
