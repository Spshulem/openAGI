using System.Text;
using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;

namespace OpenAGI.Core.Tests;

public class ServerSentEventParserTests
{
    [Fact]
    public async Task ParsesNamedEventsMultilineDataAndComments()
    {
        var raw = ": ping\n\nevent: status\ndata: {\"stage\":\"model\"}\n\nevent: delta\ndata: {\"text\":\"Hel\",\ndata: \"reset\":false}\n\ndata: tail";
        var frames = new List<ServerSentEvent>();
        await foreach (var f in ServerSentEventParser.ReadAsync(new MemoryStream(Encoding.UTF8.GetBytes(raw)))) frames.Add(f);
        Assert.Equal(3, frames.Count);
        Assert.Equal("status", frames[0].Event);
        Assert.Equal("delta", frames[1].Event);
        Assert.Equal("{\"text\":\"Hel\",\n\"reset\":false}", frames[1].Data);
        Assert.Equal("message", frames[2].Event);
        Assert.Equal("tail", frames[2].Data);
    }

    [Theory]
    [InlineData("status", "{\"stage\":\"tool\",\"tool\":\"web_search\"}", typeof(SupervisorStreamUpdate.Status))]
    [InlineData("delta", "{\"text\":\"Hi\",\"reset\":true}", typeof(SupervisorStreamUpdate.Delta))]
    [InlineData("final", "{\"reply\":\"Done\"}", typeof(SupervisorStreamUpdate.Final))]
    [InlineData("failure", "{\"code\":\"stopped\",\"error\":\"Stopped\"}", typeof(SupervisorStreamUpdate.Failure))]
    public void MapsStreamFrames(string name, string data, Type expected)
    {
        var update = HubClient.MapStreamFrame(new ServerSentEvent(name, data));
        Assert.IsType(expected, update);
    }

    [Fact]
    public void IgnoresHeartbeatAndSessionFrames()
    {
        Assert.Null(HubClient.MapStreamFrame(new ServerSentEvent("heartbeat", "{}")));
        Assert.Null(HubClient.MapStreamFrame(new ServerSentEvent("session", "{\"id\":\"s\"}")));
    }

    [Fact]
    public void DeltaResetAndToolStatusAreRead()
    {
        var d = Assert.IsType<SupervisorStreamUpdate.Delta>(HubClient.MapStreamFrame(new ServerSentEvent("delta", "{\"text\":\"x\",\"reset\":true}")));
        Assert.True(d.Reset);
        var s = Assert.IsType<SupervisorStreamUpdate.Status>(HubClient.MapStreamFrame(new ServerSentEvent("status", "{\"stage\":\"tool\",\"tool\":\"gh\"}")));
        Assert.Equal("Running gh", new SupervisorTurnProgress("r", s.Stage, s.Tool, null).Describe());
    }
}
