using Microsoft.UI.Xaml;
using OpenAGI.Core.Hub;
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
            var vm = new MainViewModel(new InMemoryConnectionStore(), c => new HubClient(c, canned));
            Root.Attach(vm);
            SelfTest.Pass("xaml-loaded");
            await vm.UseConnectionAsync(new HubConnection(HubConnection.LocalBaseUrl, "self-test", HubAuthMode.LocalOwner), persist: false);
            Check(vm.Status == ConnectionStatus.Connected, "connected");
            Check(vm.Supervisor.Messages.Count == 2, "general-history");
            Check(vm.NeedsYou.Items.Count == 2, "needs-you-cards");
            Check(vm.Workspaces.Rows.Count(r => r.IsSession) >= 2, "workspaces-sidebar");
            Check(vm.Models.ActiveLabel == "GPT-6.2 Sol", "model-picker");

            vm.Supervisor.Draft = "Status of the Windows app?";
            await vm.Supervisor.SendAsync();
            Check(vm.Supervisor.Error is null && canned.SawMessagePost, "general-send-stream");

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
