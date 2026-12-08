using System.Text.Json.Serialization;
using System.Text.Json;

namespace OpenAGI.Windows;

public sealed record HealthEnvelope(
    [property: JsonPropertyName("ok")] bool Ok,
    [property: JsonPropertyName("firstRun")] bool FirstRun,
    [property: JsonPropertyName("status")] HealthStatus? Status);

public sealed record HealthStatus(
    [property: JsonPropertyName("agentHost")] AgentHostStatus? AgentHost,
    [property: JsonPropertyName("memory")] MemoryStatus? Memory);

public sealed record AgentHostStatus(
    [property: JsonPropertyName("provider")] string? Provider,
    [property: JsonPropertyName("providerConfigured")] bool ProviderConfigured,
    [property: JsonPropertyName("sessions")] int Sessions);

public sealed record MemoryStatus(
    [property: JsonPropertyName("short")] int Short,
    [property: JsonPropertyName("medium")] int Medium,
    [property: JsonPropertyName("long")] int Long);

public sealed record SupervisorState(
    [property: JsonPropertyName("mode")] string? Mode,
    [property: JsonPropertyName("lastOwnerAckAt")] string? LastOwnerAckAt,
    [property: JsonPropertyName("questions")] IReadOnlyList<SupervisorQuestion>? Questions,
    [property: JsonPropertyName("activeWork")] IReadOnlyList<JsonElement>? ActiveWork);

public sealed record SessionSummary(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("lastMessage")] string? LastMessage,
    [property: JsonPropertyName("updatedAt")] string? UpdatedAt);

public sealed record Session(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("messages")] IReadOnlyList<SessionMessage> Messages);

public sealed record SessionMessage(
    [property: JsonPropertyName("role")] string? Role,
    [property: JsonPropertyName("content")] JsonElement Content,
    [property: JsonPropertyName("createdAt")] string? CreatedAt);

public sealed record SupervisorQuestion(
    [property: JsonPropertyName("id")] string? Id,
    [property: JsonPropertyName("question")] string? Question,
    [property: JsonPropertyName("status")] string? Status);
