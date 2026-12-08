using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using OpenAGI.Core.Hub;
using OpenAGI.Core.ViewModels;

namespace OpenAGI.Windows;

/// Saves the paired Hub credential in %LOCALAPPDATA%\OpenAGI\hub-connection.bin,
/// encrypted with DPAPI for the current Windows user (never plaintext on disk).
/// The local owner token is never copied here; it stays in %USERPROFILE%\.openagi\.env.
public sealed class DpapiConnectionStore : IConnectionStore
{
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("OpenAGI.Windows.HubConnection.v1");
    private readonly string _path;

    public DpapiConnectionStore(string? path = null)
    {
        _path = path ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OpenAGI", "hub-connection.bin");
    }

    private sealed record Saved(string BaseUrl, string Token, string Mode, string? NodeId, string? Name);

    public HubConnection? Load()
    {
        try
        {
            if (!File.Exists(_path)) return null;
            var json = Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(_path), Entropy, DataProtectionScope.CurrentUser));
            var s = JsonSerializer.Deserialize<Saved>(json);
            if (s is null || !Uri.TryCreate(s.BaseUrl, UriKind.Absolute, out var url) || !Enum.TryParse<HubAuthMode>(s.Mode, out var mode)) return null;
            return new HubConnection(url, s.Token, mode, s.NodeId, s.Name);
        }
        catch (Exception e) when (e is CryptographicException or IOException or JsonException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    public void Save(HubConnection c)
    {
        if (c.Mode == HubAuthMode.LocalOwner) return;
        Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
        var json = JsonSerializer.Serialize(new Saved(c.BaseUrl.ToString(), c.Token, c.Mode.ToString(), c.NodeId, c.Name));
        File.WriteAllBytes(_path, ProtectedData.Protect(Encoding.UTF8.GetBytes(json), Entropy, DataProtectionScope.CurrentUser));
    }

    public void Clear()
    {
        try { File.Delete(_path); } catch (IOException) { }
    }
}
