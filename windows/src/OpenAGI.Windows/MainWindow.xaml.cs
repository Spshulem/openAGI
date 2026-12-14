using Microsoft.UI.Xaml;
using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;
using OpenAGI.Core.ViewModels;

namespace OpenAGI.Windows;

public sealed partial class MainWindow : Window
{
    public MainWindow()
    {
        InitializeComponent();
        ExtendsContentIntoTitleBar = false;
        AppWindow.Resize(new global::Windows.Graphics.SizeInt32(1360, 860));
        Closed += async (_, _) => { if (Root.ViewModel is { } vm) await vm.DisposeAsync(); };
    }

    public async void StartHub()
    {
        var vm = new MainViewModel(new DpapiConnectionStore());
        Root.Attach(vm);
        await vm.StartAsync();
    }

    /// Drives the real view models and XAML against canned Hub data (no network).
    public async void RunSelfTest()
    {
        try
        {
            var canned = new SelfTestHub();
            HubConnection? local = null;
            await using var vm = new MainViewModel(new InMemoryConnectionStore(), c => new HubClient(c, canned), local: () => local);
            Root.Attach(vm);
            SelfTest.Pass("xaml-loaded");
            await vm.StartAsync();
            Root.UpdateLayout();
            Check(vm.Status == ConnectionStatus.SetupRequired && Root.IsLocalSetupVisible, "local-setup-handoff");
            canned.FirstRun = false;
            local = new HubConnection(HubConnection.LocalBaseUrl, "self-test", HubAuthMode.LocalOwner);
            await vm.ConnectLocalCommand.ExecuteAsync();
            Check(vm.Status == ConnectionStatus.Connected, "connected");
            Check(vm.Supervisor.Messages.Count == 2, "general-history");
            Check(vm.NeedsYou.Items.Count == 2, "needs-you-cards");
            Check(vm.Workspaces.Rows.Count(r => r.IsSession) >= 2, "workspaces-sidebar");
            Check(vm.Models.ActiveLabel == "GPT-6.2 Sol", "model-picker");

            vm.Supervisor.Draft = "Status of the Windows app?";
            await vm.Supervisor.SendAsync();
            Check(vm.Supervisor.Error is null && canned.SawMessagePost, "general-send-stream");

            canned.Busy = true;
            await vm.Supervisor.RefreshAsync();
            vm.Supervisor.Draft = "Follow up from Windows";
            await vm.Supervisor.SendAsync();
            Root.UpdateLayout();
            Check(vm.Supervisor.QueueItems.Count == 1 && Root.IsQueueVisible, "shared-queue");
            var queued = vm.Supervisor.QueueItems.Single();
            Check(await vm.Supervisor.UpdateQueueAsync(queued, SupervisorQueueAction.Edit, "Edited follow-up")
                && vm.Supervisor.QueueItems.Single().Text == "Edited follow-up", "shared-queue-edit");
            Check(await vm.Supervisor.UpdateQueueAsync(vm.Supervisor.QueueItems.Single(), SupervisorQueueAction.Remove)
                && vm.Supervisor.QueueItems.Count == 0, "shared-queue-remove");

            // Use a disposable path and a canned token, never the current user's store.
            var temp = Path.Combine(Path.GetTempPath(), "openagi-windows-smoke-" + Guid.NewGuid());
            try
            {
                var path = Path.Combine(temp, "hub-connection.bin");
                var paired = new HubConnection(new Uri("https://hub.invalid"), "mock-token", HubAuthMode.PairedNode, "mobile:win-smoke");
                new DpapiConnectionStore(path).Save(paired);
                Check(new DpapiConnectionStore(path).Load() == paired, "paired-connection-persistence");
            }
            finally { if (Directory.Exists(temp)) Directory.Delete(temp, recursive: true); }

            var session = vm.Workspaces.Rows.First(r => r.IsSession).Session!;
            await Root.OpenAgentAsync(session);
            Check(vm.AgentChat.Messages.Count > 0, "agent-chat-viewer");

            Root.ShowNeedsYou();
            Root.UpdateLayout();
            SelfTest.Pass("layout");
            SelfTest.Finish(true);
        }
        catch (Exception e)
        {
            SelfTest.Finish(false, e.ToString());
        }
    }

    private static void Check(bool ok, string name)
    {
        if (!ok) throw new InvalidOperationException("Self-test check failed: " + name);
        SelfTest.Pass(name);
    }
}
