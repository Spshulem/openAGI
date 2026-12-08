using OpenAGI.Core.Hub;

namespace OpenAGI.Core.Tests;

public class ConnectionTests
{
    [Fact]
    public void ParsesPairingLink()
    {
        var link = PairingLink.TryParse("openagi://pair?url=https%3A%2F%2Fhub.example.ts.net&code=123456");
        Assert.NotNull(link);
        Assert.Equal("https://hub.example.ts.net/", link!.ServerUrl.ToString());
        Assert.Equal("123456", link.Code);
    }

    [Theory]
    [InlineData("openagi://pair?url=http://x&code=12345")]
    [InlineData("openagi://pair?url=http://x&code=abcdef")]
    [InlineData("openagi://other?url=http://x&code=123456")]
    [InlineData("https://pair?url=http://x&code=123456")]
    [InlineData("openagi://pair?url=ftp://x&code=123456")]
    [InlineData("")]
    public void RejectsBadPairingLinks(string raw) => Assert.Null(PairingLink.TryParse(raw));

    [Theory]
    [InlineData("192.168.1.5", "http://192.168.1.5:43210/")]
    [InlineData("hub.local:8080", "http://hub.local:8080/")]
    [InlineData("https://hub.ts.net/", "https://hub.ts.net/")]
    public void NormalizesTypedServer(string raw, string expected) =>
        Assert.Equal(expected, PairingLink.NormalizeServer(raw)!.ToString());

    [Fact]
    public void NodeIdentityMatchesHubValidation()
    {
        var (id, token) = PairingLink.NewNodeIdentity();
        Assert.Matches("^[a-zA-Z0-9:_-]{1,240}$", id);
        Assert.Matches("^[a-zA-Z0-9_-]{43}$", token);
    }

    [Fact]
    public void ReadsOwnerTokenFromDotEnv()
    {
        var dir = Directory.CreateTempSubdirectory("openagi-test-").FullName;
        try
        {
            File.WriteAllText(Path.Combine(dir, ".env"), "# comment\nPORT=43210\nOPENAGI_AUTH_TOKEN = \"abc123\" \n");
            var prior = Environment.GetEnvironmentVariable("OPENAGI_AUTH_TOKEN");
            Environment.SetEnvironmentVariable("OPENAGI_AUTH_TOKEN", null);
            try
            {
                Assert.Equal("abc123", HubConnection.DiscoverLocalOwnerToken(dir));
                var local = HubConnection.Local(dir)!;
                Assert.Equal(HubAuthMode.LocalOwner, local.Mode);
                Assert.Equal("http://127.0.0.1:43210/", local.BaseUrl.ToString());
            }
            finally { Environment.SetEnvironmentVariable("OPENAGI_AUTH_TOKEN", prior); }
        }
        finally { Directory.Delete(dir, true); }
    }

    [Fact]
    public void MissingDotEnvMeansNoLocalHub()
    {
        var prior = Environment.GetEnvironmentVariable("OPENAGI_AUTH_TOKEN");
        Environment.SetEnvironmentVariable("OPENAGI_AUTH_TOKEN", null);
        try { Assert.Null(HubConnection.Local(Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString()))); }
        finally { Environment.SetEnvironmentVariable("OPENAGI_AUTH_TOKEN", prior); }
    }
}
