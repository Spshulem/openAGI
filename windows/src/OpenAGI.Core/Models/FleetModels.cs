using System.Text.Json.Nodes;

namespace OpenAGI.Core.Models;

/// One agent session the Supervisor watches (GET /fleet/api/state → snapshot.threads[]).
public sealed record FleetThread(
    string Key,
    string Title,
    string? Project,
    string? Repo,
    string? Workspace,
    string? Cwd,
    string? Host,
    string? Subchannel,
    string State,
    string? LastActivityAt,
    string? LastAgentText,
    string? PrRef,
    string? PrUrl,
    string? PrState,
    string? Health,
    string? Provider)
{
    public static FleetThread? From(JsonNode? n)
    {
        var key = n.NonEmpty("key");
        if (key is null) return null;
        var pr = n.Obj("pr");
        return new FleetThread(key,
            n.NonEmpty("title") ?? n.NonEmpty("name") ?? key,
            n.NonEmpty("project"), n.NonEmpty("repo"), n.NonEmpty("workspace"), n.NonEmpty("cwd"),
            n.NonEmpty("host"), n.NonEmpty("subchannel"),
            n.NonEmpty("state") ?? n.NonEmpty("agentStatus") ?? "idle",
            n.NonEmpty("lastActivityAt"), n.Str("lastAgentText"),
            pr.NonEmpty("ref") ?? n.NonEmpty("prRef"), pr.NonEmpty("url") ?? n.NonEmpty("prURL"),
            pr is null ? null : pr.NonEmpty("state") ?? "OPEN",
            n.NonEmpty("health"), n.NonEmpty("provider"));
    }
}

/// A button on a decision card (SupervisorCardAction in the iOS/Mac protocol).
public sealed record CardAction(string Op, string Label, string? Value, bool Destructive, bool Recommended, bool AdminBypass)
{
    /// Destructive or admin-bypass choices are confirmed by the owner first and
    /// sent with `confirmed: true`, as the Mac/iOS Needs-you views do.
    public bool RequiresConfirmation => Destructive || AdminBypass;

    public static CardAction? From(JsonNode? n)
    {
        var op = n.NonEmpty("op");
        if (op is null) return null;
        return new CardAction(op, n.NonEmpty("label") ?? op, n.NonEmpty("value"),
            n.Bool("destructive"), n.Bool("recommended"), n.Bool("adminBypass"));
    }
}

/// A `#needs-you` decision card (GET /fleet/api/state → cards[] where needsYou).
public sealed record DecisionCard(
    string Id,
    string Headline,
    string? Fact,
    string? Summary,
    string? Recommendation,
    string KindLabel,
    string? Project,
    string? ThreadKey,
    string? QuestionId,
    string? PrRef,
    string? PrUrl,
    string? NoticedAt,
    string? Revision,
    bool NeedsYou,
    bool Risky,
    bool CanReply,
    IReadOnlyList<CardAction> Actions,
    IReadOnlyList<string> SuggestedReplies)
{
    public static DecisionCard? From(JsonNode? n)
    {
        var id = n.NonEmpty("id");
        if (id is null) return null;
        var actions = new List<CardAction>();
        if (CardAction.From(n.Obj("primaryAction")) is { } p) actions.Add(p);
        if (CardAction.From(n.Obj("secondaryAction")) is { } s) actions.Add(s);
        actions.AddRange(n.Arr("extraActions").Select(CardAction.From).OfType<CardAction>());
        if (actions.Count == 0 && CardAction.From(n.Obj("decisionAction")) is { } d) actions.Add(d);
        // De-duplicate by (op, value) — the Hub may echo the decision action as primary.
        actions = actions.GroupBy(a => (a.Op, a.Value)).Select(g => g.First())
            .OrderByDescending(a => a.Recommended).ToList();
        return new DecisionCard(id,
            n.NonEmpty("decisionHeadline") ?? n.NonEmpty("headline") ?? n.NonEmpty("title") ?? "Needs your decision",
            n.NonEmpty("decisionFact"), n.NonEmpty("summary") ?? n.NonEmpty("agentSummary"), n.NonEmpty("recommendation"),
            n.NonEmpty("kindLabel") ?? "Needs you", n.NonEmpty("project"),
            n.NonEmpty("threadKey"), n.NonEmpty("questionId"), n.NonEmpty("prRef"), n.NonEmpty("prUrl"),
            n.NonEmpty("noticedAt"), n.NonEmpty("revision"),
            n.Bool("needsYou", true), n.Bool("risky"), n.Bool("canReply"), actions, n.Strings("suggestedReplies"));
    }
}

/// An open question the Supervisor raised (GET /fleet/api/state → questions[]).
public sealed record FleetQuestion(string Id, string Title, string? Body, IReadOnlyList<string> Options, string? ThreadKey,
    IReadOnlyList<string> ThreadKeys, string? Kind, bool NeedsYou, bool CanReply, string? Project, string? CreatedAt)
{
    public IEnumerable<string> AllThreadKeys => ThreadKey is null ? ThreadKeys : ThreadKeys.Prepend(ThreadKey).Distinct();

    public static FleetQuestion? From(JsonNode? n) => n.NonEmpty("id") is { } id
        ? new FleetQuestion(id, n.NonEmpty("decisionHeadline") ?? n.NonEmpty("title") ?? "Question", n.NonEmpty("decisionFact") ?? n.NonEmpty("body"),
            // "dismiss" is a control, not a choice (FleetModels.swift).
            n.Strings("options").Where(o => !o.Equals("dismiss", StringComparison.OrdinalIgnoreCase)).ToList(),
            n.NonEmpty("threadKey"), n.Strings("threadKeys"), n.NonEmpty("kind"),
            n.Bool("needsYou", true), n.Bool("canReply"), n.NonEmpty("project"), n.NonEmpty("createdAt") ?? n.NonEmpty("askedAt"))
        : null;
}

/// Project → theme → session hierarchy (GET /fleet/api/hierarchy).
public sealed record HierarchySession(string Key, string? Title, string? State, string? Host, string? Cwd, string? LastActivityAt);
public sealed record HierarchyTheme(string Name, IReadOnlyList<HierarchySession> Sessions);
public sealed record HierarchyProject(string Name, string? Repo, bool Pinned, IReadOnlyList<HierarchyTheme> Themes)
{
    public static IReadOnlyList<HierarchyProject> ListFrom(JsonNode? root) =>
        root.Arr("projects").Select(p => p.NonEmpty("name") is { } name
            ? new HierarchyProject(name, p.NonEmpty("repo"), p.Bool("pinned"),
                p.Arr("themes").Select(t => new HierarchyTheme(t.NonEmpty("name") ?? "General",
                    t.Arr("sessions").Select(s => s.NonEmpty("key") is { } k
                        ? new HierarchySession(k, s.NonEmpty("title"), s.NonEmpty("state"), s.NonEmpty("host"), s.NonEmpty("cwd"), s.NonEmpty("lastActivityAt"))
                        : null).OfType<HierarchySession>().ToList())).ToList())
            : null).OfType<HierarchyProject>().ToList();
}

public sealed record FleetState(
    string? Mode,
    bool Enabled,
    bool Running,
    IReadOnlyList<FleetThread> Threads,
    IReadOnlyList<DecisionCard> Cards,
    IReadOnlyList<FleetQuestion> Questions,
    string? LastError)
{
    public static readonly FleetState Empty = new(null, false, false, [], [], [], null);

    public IEnumerable<DecisionCard> NeedsYouCards => Cards.Where(c => c.NeedsYou);

    public static FleetState From(JsonNode? root)
    {
        var lastError = root.Str("lastError") ?? root.Obj("lastError").NonEmpty("message");
        return new FleetState(root.NonEmpty("mode"), root.Bool("enabled"), root.Bool("running"),
            root.Obj("snapshot").Arr("threads").Select(FleetThread.From).OfType<FleetThread>().ToList(),
            root.Arr("cards").Select(DecisionCard.From).OfType<DecisionCard>().ToList(),
            root.Arr("questions").Select(FleetQuestion.From).OfType<FleetQuestion>().ToList(),
            lastError);
    }
}

/// One message in an agent session transcript (GET /fleet/api/threads/{key} → thread.conversation.messages[]).
public sealed record AgentMessage(string Id, string Role, string Text, string? At, string? Actor)
{
    public bool IsOwner => Role.Equals("user", StringComparison.OrdinalIgnoreCase) || Role.Equals("owner", StringComparison.OrdinalIgnoreCase);
}

public sealed record AgentThreadDetail(string Key, IReadOnlyList<AgentMessage> Messages, bool HasOlder, string? UnavailableReason)
{
    public static AgentThreadDetail From(JsonNode? root)
    {
        var t = root.Obj("thread") ?? root as JsonObject;
        var conv = t.Obj("conversation");
        var msgs = conv.Arr("messages").Select((m, i) => new AgentMessage(
            m.NonEmpty("id") ?? $"m{i}", m.NonEmpty("role") ?? "agent", m.Str("text") ?? "", m.NonEmpty("at"), m.NonEmpty("actor"))).ToList();
        if (msgs.Count == 0 && t.Obj("lastAgentMessage") is { } last && last.Str("text") is { Length: > 0 } lastText)
            msgs.Add(new AgentMessage("last-agent", "assistant", lastText, last.NonEmpty("at"), null));
        return new AgentThreadDetail(t.NonEmpty("key") ?? "", msgs, conv.Bool("hasOlder"), conv.NonEmpty("unavailableReason"));
    }
}

/// Live per-session settings (GET /fleet/api/threads/{key}/settings → settings).
public sealed record SessionSettings(string? Model, string? ReasoningEffort, IReadOnlyList<string> ModelOptions, IReadOnlyList<string> EffortOptions, string? TargetFingerprint)
{
    public static SessionSettings? From(JsonNode? root)
    {
        var s = root.Obj("settings");
        if (s is null) return null;
        var current = s.Obj("current");
        var supported = s.Obj("supported");
        static List<string> Options(JsonNode? sup, string key) => sup.Arr(key)
            .Select(o => o is JsonValue v && v.TryGetValue<string>(out var str) ? str : o.NonEmpty("id") ?? o.NonEmpty("value"))
            .OfType<string>().ToList();
        return new SessionSettings(
            current.NonEmpty("model") ?? s.NonEmpty("model"),
            current.NonEmpty("reasoningEffort") ?? s.NonEmpty("reasoningEffort"),
            Options(supported, "model"), Options(supported, "reasoningEffort"),
            s.NonEmpty("targetFingerprint") ?? root.NonEmpty("targetFingerprint"));
    }
}

/// GET/POST /settings/models.
public sealed record ModelSettings(string? Preference, string? ActiveProvider, string? ActiveModel, bool AnthropicConfigured, bool OpenAIConfigured, bool ChatGPTSignedIn)
{
    public static ModelSettings From(JsonNode? root)
    {
        var active = root.Obj("active");
        var providers = root.Obj("providers");
        return new ModelSettings(root.NonEmpty("preference"), active.NonEmpty("provider"), active.NonEmpty("model"),
            providers.Obj("anthropic").Bool("configured"), providers.Obj("openai").Bool("configured"),
            providers.Obj("chatgpt").Bool("signedIn"));
    }
}

public sealed record HubHealth(bool Ok, string? Version, string? Raw)
{
    public static HubHealth From(JsonNode? root, string? raw) =>
        new(root.Bool("ok", true) && root.Str("status") is null or "ok" or "healthy", root.NonEmpty("version"), raw);
}
