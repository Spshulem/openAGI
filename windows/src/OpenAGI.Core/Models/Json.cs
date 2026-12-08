using System.Text.Json.Nodes;

namespace OpenAGI.Core.Models;

/// Lenient readers over JsonNode. The Hub's JSON grows fields constantly and
/// older Hubs omit newer ones; like the Swift clients (`try?` per field), a
/// missing or wrongly-typed field must never fail the whole decode.
internal static class Json
{
    public static string? Str(this JsonNode? node, string key)
    {
        if (node is not JsonObject o || !o.TryGetPropertyValue(key, out var v) || v is null) return null;
        if (v is JsonValue jv)
        {
            if (jv.TryGetValue<string>(out var s)) return s;
            if (jv.TryGetValue<double>(out var d)) return d.ToString(System.Globalization.CultureInfo.InvariantCulture);
            if (jv.TryGetValue<bool>(out var b)) return b ? "true" : "false";
        }
        return null;
    }

    public static string? NonEmpty(this JsonNode? node, string key) =>
        node.Str(key)?.Trim() is { Length: > 0 } s ? s : null;

    public static bool Bool(this JsonNode? node, string key, bool fallback = false)
    {
        if (node is not JsonObject o || !o.TryGetPropertyValue(key, out var v) || v is not JsonValue jv) return fallback;
        return jv.TryGetValue<bool>(out var b) ? b : fallback;
    }

    public static int? Int(this JsonNode? node, string key)
    {
        if (node is not JsonObject o || !o.TryGetPropertyValue(key, out var v) || v is not JsonValue jv) return null;
        if (jv.TryGetValue<int>(out var i)) return i;
        if (jv.TryGetValue<double>(out var d)) return (int)d;
        return null;
    }

    public static JsonObject? Obj(this JsonNode? node, string key) =>
        node is JsonObject o && o.TryGetPropertyValue(key, out var v) ? v as JsonObject : null;

    public static IEnumerable<JsonNode> Arr(this JsonNode? node, string key) =>
        node is JsonObject o && o.TryGetPropertyValue(key, out var v) && v is JsonArray a
            ? a.Where(x => x is not null).Cast<JsonNode>()
            : [];

    public static List<string> Strings(this JsonNode? node, string key) =>
        node.Arr(key).OfType<JsonValue>().Select(v => v.TryGetValue<string>(out var s) ? s : null)
            .Where(s => !string.IsNullOrWhiteSpace(s)).Cast<string>().ToList();
}

/// Public wrappers so the Hub layer can share the lenient readers.
public static class JsonPublic
{
    public static string? StrPublic(this JsonNode? n, string key) => n.Str(key);
    public static string? NonEmptyPublic(this JsonNode? n, string key) => n.NonEmpty(key);
    public static bool BoolPublic(this JsonNode? n, string key) => n.Bool(key);
    public static JsonObject? ObjPublic(this JsonNode? n, string key) => n.Obj(key);
}
