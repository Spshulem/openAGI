using System.Text.Json.Nodes;

namespace OpenAGI.Core.Models;

/// One line of the shared Supervisor conversation (#general).
/// Mirrors SyncedSupervisorMessage in mac/.../SharedSupervisorClient.swift.
public sealed record SupervisorMessage(
    string Id,
    string Role,
    string Text,
    string? At,
    string? SourceName = null,
    string? RequestId = null,
    IReadOnlyList<string>? ToolNames = null,
    IReadOnlyList<string>? DispatchedAgentKeys = null)
{
    public bool IsUser => Role.Equals("user", StringComparison.OrdinalIgnoreCase);
    public bool IsAssistant => Role.Equals("assistant", StringComparison.OrdinalIgnoreCase);

    public static SupervisorMessage? From(JsonNode? n)
    {
        var id = n.NonEmpty("id");
        var role = n.NonEmpty("role");
        if (id is null || role is null) return null;
        var tools = n.Arr("tools").Select(t => t.NonEmpty("name") ?? t.NonEmpty("tool")).OfType<string>().ToList();
        var agents = n.Arr("dispatchedAgents").Select(a => a.NonEmpty("key") ?? a.NonEmpty("threadKey")).OfType<string>().ToList();
        return new SupervisorMessage(id, role, n.Str("text") ?? "", n.Str("at"), n.NonEmpty("sourceName"),
            n.NonEmpty("requestId"), tools, agents);
    }
}

/// A turn the Hub is still running (GET /conversations/supervisor/messages → inFlight[]).
public sealed record SupervisorTurnProgress(string RequestId, string Stage, string? Tool, string? StartedAt)
{
    public static SupervisorTurnProgress? From(JsonNode? n) =>
        n.NonEmpty("requestId") is { } id ? new(id, n.NonEmpty("stage") ?? "model", n.NonEmpty("tool"), n.NonEmpty("startedAt")) : null;

    public string Describe() => Stage switch
    {
        "queued" => "Queued",
        "tool" when Tool is not null => $"Running {Tool}",
        "tool" => "Running a tool",
        "model" => "Thinking",
        _ => char.ToUpperInvariant(Stage[0]) + Stage[1..],
    };
}

public sealed record SupervisorHistory(IReadOnlyList<SupervisorMessage> Messages, IReadOnlyList<SupervisorTurnProgress> InFlight,
    SupervisorQueueSnapshot? Queue = null)
{
    public static SupervisorHistory From(JsonNode? root) => new(
        root.Arr("messages").Select(SupervisorMessage.From).OfType<SupervisorMessage>().ToList(),
        root.Arr("inFlight").Select(SupervisorTurnProgress.From).OfType<SupervisorTurnProgress>().ToList(),
        SupervisorQueueSnapshot.From(root.Obj("queue")));
}

public sealed record SupervisorQueueItem(string RequestId, string Text, string State, int Revision, string? SourceName,
    string? Lane, string? HeldBy, string? WaitReason, bool HeldByMe = false)
{
    public bool CanEdit => State == "queued";
    public bool IsRunning => State == "running";
    public string Detail => string.Join(" · ", new[] {
        State switch { "running" when Lane == "parallel" => "Running in parallel", "running" => "Running",
            "held" => "Being edited", _ => "Queued" }, HeldBy ?? SourceName, WaitReason }.OfType<string>());

    internal static SupervisorQueueItem? From(JsonNode? n) =>
        n.NonEmpty("requestId") is { } id && n.Int("revision") is { } revision && n.NonEmpty("state") is { } state
            ? new(id, n.Str("text") ?? "", state, revision, n.Obj("source").NonEmpty("name"),
                n.NonEmpty("lane"), n.NonEmpty("heldBy"), n.NonEmpty("waitReason"), n.Bool("heldByMe"))
            : null;
}

public sealed record SupervisorQueueSnapshot(int Revision, IReadOnlyList<SupervisorQueueItem> Items)
{
    internal static SupervisorQueueSnapshot? From(JsonNode? n) => n.Int("revision") is { } revision
        ? new(revision, n.Arr("items").Select(SupervisorQueueItem.From).OfType<SupervisorQueueItem>().ToList()) : null;
}

public sealed record SupervisorQueueResult(SupervisorQueueSnapshot? Queue, string? Status, string? Tool)
{
    internal static SupervisorQueueResult From(JsonNode? n) => new(SupervisorQueueSnapshot.From(n.Obj("queue")),
        n.NonEmpty("status"), n.NonEmpty("tool"));
}

public enum SupervisorQueueAction { Hold, Release, Edit, Remove, SendNow, RunInParallel }

/// Live frames from POST /message with Accept: text/event-stream
/// (see the "Stream lifecycle" comment in src/hosted-interface.js).
public abstract record SupervisorStreamUpdate
{
    public sealed record Status(string Stage, string? Tool) : SupervisorStreamUpdate;
    public sealed record Delta(string Text, bool Reset) : SupervisorStreamUpdate;
    public sealed record Final(string? Text) : SupervisorStreamUpdate;
    public sealed record Failure(string? Code, string Error) : SupervisorStreamUpdate;
}
