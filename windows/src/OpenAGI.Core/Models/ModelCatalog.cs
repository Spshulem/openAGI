namespace OpenAGI.Core.Models;

public sealed record ModelOption(string Id, string Label, string Provider, string ModelField)
{
    public override string ToString() => Label;
}

/// The curated Supervisor model list and reasoning-effort levels, kept in step
/// with MacModelOption (mac/.../SharedSupervisorClient.swift) and
/// REASONING_EFFORTS (src/model-router.js).
public static class ModelCatalog
{
    /// POST /settings/models preferences and the field that carries the model id.
    public const string OpenAIPreference = "openai";
    public const string AnthropicPreference = "anthropic";

    public static readonly IReadOnlyList<ModelOption> Curated =
    [
        new("gpt-6.3-astra", "GPT-6.3 Astra", OpenAIPreference, "openaiModel"),
        new("gpt-6.2-sol", "GPT-6.2 Sol", OpenAIPreference, "openaiModel"),
        new("claude-opus-5-6", "Claude Opus 5.6", AnthropicPreference, "anthropicModel"),
        new("claude-sonnet-5-5", "Claude Sonnet 5.5", AnthropicPreference, "anthropicModel"),
        new("claude-opus-5-5", "Claude Opus 5.5", AnthropicPreference, "anthropicModel"),
    ];

    public static readonly IReadOnlyList<string> ReasoningEfforts = ["none", "minimal", "low", "medium", "high", "xhigh"];

    /// The default effort for new turns (the Hub's frontier default, #564).
    public const string DefaultEffort = "medium";

    public static ModelOption Default => Curated[0];

    public static ModelOption? Find(string? id) =>
        id is null ? null : Curated.FirstOrDefault(m => m.Id.Equals(id.Trim(), StringComparison.OrdinalIgnoreCase));

    public static string DisplayName(string? id) =>
        string.IsNullOrWhiteSpace(id) ? "Model" : Find(id)?.Label ?? id.Trim();

    public static string EffortLabel(string? effort) => effort switch
    {
        "xhigh" => "Extra high",
        null or "" => "Default",
        _ => char.ToUpperInvariant(effort[0]) + effort[1..],
    };

    /// Same alias handling as normalizeReasoningEffort in src/session-reasoning-effort.js.
    public static string? NormalizeEffort(string? value)
    {
        var raw = (value ?? "").Trim().ToLowerInvariant().Replace('_', ' ');
        raw = string.Join(' ', raw.Split(' ', StringSplitOptions.RemoveEmptyEntries));
        if (raw.Length == 0) return null;
        var mapped = raw switch
        {
            "extra high" or "extra-high" or "extrahigh" or "x-high" or "x high" or "very high" => "xhigh",
            "med" or "normal" => "medium",
            "min" or "minimum" => "minimal",
            "off" => "none",
            _ => raw,
        };
        return ReasoningEfforts.Contains(mapped) ? mapped : null;
    }

    /// Body for POST /settings/models selecting a curated model.
    public static Dictionary<string, object> SelectionBody(ModelOption model) => new()
    {
        ["preference"] = model.Provider,
        [model.ModelField] = model.Id,
    };
}
