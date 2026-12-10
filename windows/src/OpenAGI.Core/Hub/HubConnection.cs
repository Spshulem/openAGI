using System.Security.Cryptography;

namespace OpenAGI.Core.Hub;

/// How this client authenticates against a Hub.
public enum HubAuthMode
{
    /// Owner token for a Hub running on this PC (read from %USERPROFILE%\.openagi\.env,
    /// exactly like the Mac app's AppState.authToken()).
    LocalOwner,
    /// A paired node credential minted by POST /nodes/enroll/exchange
    /// (the iPhone/Android pairing flow, platform "mobile").
    PairedNode,
}

/// Everything needed to reach and authenticate against one Hub.
public sealed record HubConnection(Uri BaseUrl, string Token, HubAuthMode Mode, string? NodeId = null, string? Name = null)
{
    public const int DefaultPort = 43210;
    public static readonly Uri LocalBaseUrl = new($"http://127.0.0.1:{DefaultPort}");

    public static string DefaultDataDir() =>
        Environment.GetEnvironmentVariable("OPENAGI_DATA_DIR") is { Length: > 0 } dir
            ? dir
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".openagi");

    /// Parses a dotenv file the way the Mac app does: KEY=VALUE per line, `#` comments,
    /// surrounding whitespace trimmed. Matching quotes are also stripped.
    public static Dictionary<string, string> ParseEnv(string text)
    {
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var raw in text.Split('\n'))
        {
            var line = raw.Trim();
            if (line.Length == 0 || line.StartsWith('#')) continue;
            var eq = line.IndexOf('=');
            if (eq <= 0) continue;
            var key = line[..eq].Trim();
            var val = line[(eq + 1)..].Trim();
            if (val.Length >= 2 && (val[0] == '"' || val[0] == '\'') && val[^1] == val[0]) val = val[1..^1];
            map[key] = val;
        }
        return map;
    }

    /// Owner token for the local Hub: OPENAGI_AUTH_TOKEN env var wins, then the data-dir .env.
    public static string? DiscoverLocalOwnerToken(string? dataDir = null)
    {
        if (Environment.GetEnvironmentVariable("OPENAGI_AUTH_TOKEN") is { Length: > 0 } env) return env;
        var path = Path.Combine(dataDir ?? DefaultDataDir(), ".env");
        try
        {
            if (!File.Exists(path)) return null;
            return ParseEnv(File.ReadAllText(path)).TryGetValue("OPENAGI_AUTH_TOKEN", out var t) && t.Length > 0 ? t : null;
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }

    public static HubConnection? Local(string? dataDir = null) =>
        DiscoverLocalOwnerToken(dataDir) is { } token ? new HubConnection(LocalBaseUrl, token, HubAuthMode.LocalOwner) : null;
}

/// A parsed `openagi://pair?url=<hub>&code=<6 digits>` link (same format the
/// Hub's "Connect a phone" window renders as a QR code).
public sealed record PairingLink(Uri ServerUrl, string Code)
{
    public static bool IsValidCode(string? code) => code is { Length: 6 } && code.All(char.IsAsciiDigit);

    public static PairingLink? TryParse(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        if (!Uri.TryCreate(raw.Trim(), UriKind.Absolute, out var uri)) return null;
        if (!uri.Scheme.Equals("openagi", StringComparison.OrdinalIgnoreCase) ||
            !uri.Host.Equals("pair", StringComparison.OrdinalIgnoreCase)) return null;
        string? url = null, code = null;
        foreach (var part in uri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var eq = part.IndexOf('=');
            if (eq < 0) continue;
            var k = Uri.UnescapeDataString(part[..eq]);
            var v = Uri.UnescapeDataString(part[(eq + 1)..].Replace('+', ' '));
            if (k == "url") url = v; else if (k == "code") code = v;
        }
        if (url is null || !IsValidCode(code)) return null;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var server) ||
            (server.Scheme != Uri.UriSchemeHttp && server.Scheme != Uri.UriSchemeHttps)) return null;
        return new PairingLink(server, code!);
    }

    /// Normalises a typed Hub address ("192.168.1.5", "hub.local:43210",
    /// "https://x.ts.net") to an absolute http(s) URL.
    public static Uri? NormalizeServer(string? raw)
    {
        var s = raw?.Trim().TrimEnd('/');
        if (string.IsNullOrEmpty(s)) return null;
        if (!s.Contains("://", StringComparison.Ordinal))
        {
            var hasPort = s.LastIndexOf(':') > s.LastIndexOf(']');
            s = "http://" + s + (hasPort ? "" : $":{HubConnection.DefaultPort}");
        }
        return Uri.TryCreate(s, UriKind.Absolute, out var u) && (u.Scheme == Uri.UriSchemeHttp || u.Scheme == Uri.UriSchemeHttps) ? u : null;
    }

    /// Fresh node identity + 43-char base64url credential, the shape
    /// /nodes/enroll/exchange validates (`^[a-zA-Z0-9_-]{43}$`).
    public static (string NodeId, string NodeToken) NewNodeIdentity()
    {
        var bytes = RandomNumberGenerator.GetBytes(32);
        var token = Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        return ("mobile:windows-" + Guid.NewGuid().ToString(), token);
    }
}
