using OpenAGI.Core.Models;
using OpenAGI.Core.Workspaces;
using OpenAGI.Core.ViewModels;

namespace OpenAGI.Core.Tests;

public class WorkspaceGroupingTests
{
    private static SessionBrief S(string id, string state, string project = "openAGI", string? at = null, string theme = "General", string? sub = null) =>
        new(id, project, sub, theme, id, null, null, state, at);

    [Theory]
    [InlineData("needs-human", WorkspaceStatusBucket.NeedsInput)]
    [InlineData("permission", WorkspaceStatusBucket.NeedsInput)]
    [InlineData("crashed", WorkspaceStatusBucket.Failed)]
    [InlineData("ci-failed", WorkspaceStatusBucket.Failed)]
    [InlineData("pr-ready", WorkspaceStatusBucket.ReadyToReview)]
    [InlineData("completed", WorkspaceStatusBucket.ReadyToReview)]
    [InlineData(" Running ", WorkspaceStatusBucket.Working)]
    [InlineData("waiting-ci", WorkspaceStatusBucket.Working)]
    [InlineData("idle", WorkspaceStatusBucket.Done)]
    [InlineData("", WorkspaceStatusBucket.Done)]
    public void BucketsByStateLikeSwift(string state, WorkspaceStatusBucket expected) =>
        Assert.Equal(expected, WorkspaceGrouping.StatusBucket(S("paseo:a", state)));

    [Fact]
    public void KeySetsOverrideStateInPriorityOrder()
    {
        var s = S("paseo:a", "running");
        Assert.Equal(WorkspaceStatusBucket.NeedsInput, WorkspaceGrouping.StatusBucket(s, new HashSet<string> { "paseo:a" }, new HashSet<string> { "paseo:a" }, new HashSet<string> { "paseo:a" }));
        Assert.Equal(WorkspaceStatusBucket.Failed, WorkspaceGrouping.StatusBucket(s, null, new HashSet<string> { "paseo:a" }, new HashSet<string> { "paseo:a" }));
        Assert.Equal(WorkspaceStatusBucket.ReadyToReview, WorkspaceGrouping.StatusBucket(s, null, new HashSet<string> { "paseo:a" }));
    }

    [Theory]
    [InlineData("openAGI", null, null, "openAGI")]
    [InlineData("3f2b1c4d-1111-2222-3333-444455556666", null, null, "general")]
    [InlineData("a1b2c3d4e5f60718", null, null, "general")]
    [InlineData("can-you-use-the-buildbetter-mcp", null, null, "general")]
    [InlineData("General", null, null, "general")]
    [InlineData("tmp", "Spshulem/openAGI", null, "openAGI")]
    [InlineData(null, null, "/home/dev/projects/buildbetter", "buildbetter")]
    [InlineData(null, null, @"C:\Users\me\src\wintool", "wintool")]
    [InlineData(null, null, "/home/dev/workspace", "general")]
    [InlineData("has space", null, null, "general")]
    public void NormalizesAndHidesUuidProjects(string? explicitName, string? repo, string? cwd, string expected) =>
        Assert.Equal(expected, WorkspaceGrouping.NormalizeProject(explicitName, repo, cwd: cwd));

    [Fact]
    public void AlwaysReturnsFiveBucketsInPaseoOrder()
    {
        var groups = WorkspaceGrouping.StatusBucketGroups([]);
        Assert.Equal(["Needs input", "Failed", "Ready to review", "Working", "Done"], groups.Select(g => g.Title));
        Assert.All(groups, g => Assert.Empty(g.Projects));
    }

    [Fact]
    public void GroupsByProjectThenThemeSortedByRecencyGeneralLast()
    {
        var sessions = new[]
        {
            S("paseo:1", "running", "openAGI", "2026-12-01T10:00:00Z"),
            S("paseo:2", "running", "openagi", "2026-12-02T10:00:00Z", theme: "Windows app"),
            S("paseo:3", "running", "general", "2026-12-03T10:00:00Z"),
            S("paseo:4", "running", "buildbetter", "2026-11-01T10:00:00Z"),
        };
        var working = WorkspaceGrouping.StatusBucketGroups(sessions).Single(g => g.Bucket == WorkspaceStatusBucket.Working);
        Assert.Equal(4, working.SessionCount);
        Assert.Equal(["openAGI", "buildbetter", "General"], working.Projects.Select(p => p.Project));
        var openagi = working.Projects[0];
        Assert.Equal(2, openagi.SessionCount);
        Assert.Equal("Windows app", openagi.Themes[0].Name);
        Assert.Null(openagi.Themes[^1].Name); // unthemed group goes last
    }

    [Fact]
    public void BuildsBriefsFromThreadsAndHierarchyWithoutDuplicates()
    {
        FleetThread T(string key, string state) => new(key, key, "openAGI", null, null, null, null, null, state, "2026-12-01T00:00:00Z", null, null, null, null, null, null);
        var hierarchy = new[]
        {
            new HierarchyProject("openAGI", null, true, [
                new HierarchyTheme("Windows", [new HierarchySession("paseo:a", "A", "running", null, null, null), new HierarchySession("paseo:b", "B", "idle", null, null, null)]),
                new HierarchyTheme("General & Standalone", [new HierarchySession("paseo:c", "", null, null, null, null)]),
            ]),
        };
        var briefs = WorkspaceGrouping.SessionBriefs([T("paseo:a", "running")], hierarchy);
        Assert.Equal(["paseo:a", "paseo:b", "paseo:c"], briefs.Select(b => b.Id));
        Assert.Equal("Windows", briefs[0].Theme);
        Assert.Equal("General", briefs[2].Theme);
        Assert.Equal("paseo:c", briefs[2].Title);
        Assert.Equal("idle", briefs[2].State);
    }

    [Fact]
    public void KeySetsFollowMacRules()
    {
        var state = new FleetState(null, true, true,
            [
                new FleetThread("paseo:red", "r", null, null, null, null, null, null, "running", null, null, null, null, null, "red", null),
                new FleetThread("paseo:pr", "p", null, null, null, null, null, null, "idle", null, null, "#1", null, "OPEN", null, null),
                new FleetThread("paseo:merged", "m", null, null, null, null, null, null, "idle", null, null, "#2", null, "MERGED", null, null),
            ],
            [],
            [
                new FleetQuestion("q1", "?", null, [], "paseo:q", [], null, true, false, null, null),
                new FleetQuestion("q2", "?", null, [], "paseo:err", [], "session-error", false, false, null, null),
            ], null);
        var (open, ready, failed) = WorkspaceGrouping.KeySets(state);
        Assert.Contains("paseo:q", open);
        Assert.Contains("paseo:red", failed);
        Assert.Contains("paseo:err", failed);
        Assert.Contains("paseo:pr", ready);
        Assert.DoesNotContain("paseo:merged", ready);
    }

    [Fact]
    public void AuthoritativeNeedsYouAndFailedRecencyWindowMatchMac()
    {
        var now = new DateTimeOffset(2026, 12, 19, 6, 0, 0, TimeSpan.Zero);
        var recent = now.AddHours(-6).ToString("O");
        var stale = now.AddHours(-72).ToString("O");

        var state = new FleetState(null, true, true,
            [
                new FleetThread("paseo:red-recent", "r", null, null, null, null, null, null, "infra-blocked", recent, null, null, null, null, "red", null),
                new FleetThread("paseo:red-stale", "s", null, null, null, null, null, null, "infra-blocked", stale, null, null, null, null, "red", null),
                new FleetThread("paseo:red-nh", "nh", null, null, null, null, null, null, "needs-human", recent, null, null, null, null, "red", null),
            ],
            [],
            [
                new FleetQuestion("q-live", "?", null, [], "paseo:live", [], "agent-ask", true, false, null, null),
                new FleetQuestion("q-open", "?", null, [], null, ["paseo:unreachable-1", "paseo:unreachable-2"], "open", true, false, null, null),
                new FleetQuestion("q-err", "?", null, [], "paseo:err", [], "session-error", false, false, null, null),
            ], null);
        var (open, ready, failed) = WorkspaceGrouping.KeySets(state, now: now);
        Assert.Equal(["paseo:live"], open);
        Assert.Contains("paseo:red-recent", failed);
        Assert.Contains("paseo:err", failed);
        Assert.DoesNotContain("paseo:red-stale", failed);
        Assert.DoesNotContain("paseo:red-nh", failed);

        var sessions = new[]
        {
            S("paseo:live", "idle-no-pr", at: stale),
            S("paseo:muted-nh", "needs-human", at: recent),
            S("paseo:recent-err", "error", at: recent),
            S("paseo:stale-err", "aborted", at: stale),
        };
        Assert.Equal(WorkspaceStatusBucket.NeedsInput, WorkspaceGrouping.StatusBucket(sessions[0], open, ready, failed, authoritativeNeedsYou: true, now: now));
        Assert.Equal(WorkspaceStatusBucket.Done, WorkspaceGrouping.StatusBucket(sessions[1], open, ready, failed, authoritativeNeedsYou: true, now: now));
        Assert.Equal(WorkspaceStatusBucket.Failed, WorkspaceGrouping.StatusBucket(sessions[2], open, ready, failed, authoritativeNeedsYou: true, now: now));
        Assert.Equal(WorkspaceStatusBucket.Done, WorkspaceGrouping.StatusBucket(sessions[3], open, ready, failed, authoritativeNeedsYou: true, now: now));
    }

    [Fact]
    public void SidebarFlattensCollapsesAndFilters()
    {
        var groups = WorkspaceGrouping.StatusBucketGroups([S("paseo:1", "running", "openAGI"), S("paseo:2", "idle", "openAGI")]);
        var rows = WorkspacesViewModel.Flatten(groups, new HashSet<WorkspaceStatusBucket> { WorkspaceStatusBucket.Done }, "");
        Assert.Equal(5, rows.Count(r => r.Kind == SidebarRowKind.Bucket));
        Assert.Single(rows, r => r.IsSession); // Done is collapsed
        Assert.Contains(rows, r => r.Kind == SidebarRowKind.Empty && r.Id.StartsWith("needsInput"));
        var filtered = WorkspacesViewModel.Flatten(groups, new HashSet<WorkspaceStatusBucket>(), "nomatch");
        Assert.DoesNotContain(filtered, r => r.IsSession);
    }
}
