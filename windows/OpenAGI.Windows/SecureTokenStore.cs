using System.Security.Cryptography;
using System.Text;
using System.IO;

namespace OpenAGI.Windows;

/// Stores the hub bearer token using Windows DPAPI for the current user.
/// The token is never written to the app settings file or put in a URL.
public sealed class SecureTokenStore
{
    private readonly string _path;

    public SecureTokenStore(string? path = null)
    {
        _path = path ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "OpenAGI", "hub-token.bin");
    }

    public void Save(string token)
    {
        if (string.IsNullOrWhiteSpace(token)) throw new ArgumentException("A token is required.", nameof(token));
        Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
        var protectedBytes = ProtectedData.Protect(
            Encoding.UTF8.GetBytes(token.Trim()), null, DataProtectionScope.CurrentUser);
        File.WriteAllBytes(_path, protectedBytes);
    }

    public string? Load()
    {
        try
        {
            if (!File.Exists(_path)) return null;
            var bytes = ProtectedData.Unprotect(File.ReadAllBytes(_path), null, DataProtectionScope.CurrentUser);
            return Encoding.UTF8.GetString(bytes);
        }
        catch (CryptographicException) { return null; }
        catch (IOException) { return null; }
    }

    public void Clear()
    {
        try { if (File.Exists(_path)) File.Delete(_path); }
        catch (IOException) { /* best effort during sign-out */ }
    }
}
