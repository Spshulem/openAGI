using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using OpenAGI.Core.Hub;
using OpenAGI.Core.Models;
using OpenAGI.Core.ViewModels;
using OpenAGI.Core.Workspaces;
using Windows.System;

namespace OpenAGI.Windows;

/// The single window layout: Workspaces sidebar | #general or agent chat | #needs-you.
/// View models live in OpenAGI.Core (unit-tested on every OS); this file only maps them to controls.
public sealed partial class MainPage : Page
{
    private bool _syncing;

    public MainPage()
    {
        InitializeComponent();
        ModelPicker.ItemsSource = ModelCatalog.Curated.ToList();
        EffortPicker.ItemsSource = ModelCatalog.ReasoningEfforts.ToList();
        EffortPicker.SelectedItem = ModelCatalog.DefaultEffort;
    }

    public MainViewModel? ViewModel { get; private set; }
    internal bool IsLocalSetupVisible => SetupOverlay.Visibility == Visibility.Visible && OpenLocalSetup.Visibility == Visibility.Visible;
    internal bool IsQueueVisible => QueuePanel.Visibility == Visibility.Visible;

    public void Attach(MainViewModel vm)
    {
        ViewModel = vm;
        if (DispatcherQueue is { } dq)
        {
            vm.UiDispatch = action =>
            {
                if (dq.HasThreadAccess) { action(); return true; }
                return dq.TryEnqueue(() => action());
            };
        }
        GeneralList.ItemsSource = vm.Supervisor.Messages;
        QueueList.ItemsSource = vm.Supervisor.QueueItems;
        AgentList.ItemsSource = vm.AgentChat.Messages;
        NeedsYouList.ItemsSource = vm.NeedsYou.Items;
        SidebarList.ItemsSource = vm.Workspaces.Rows;
        AgentModel.ItemsSource = vm.AgentChat.ModelOptions;
        AgentEffort.ItemsSource = vm.AgentChat.EffortOptions;

        vm.PropertyChanged += (_, e) => Sync(e.PropertyName);
        vm.Supervisor.PropertyChanged += (_, _) => SyncSupervisor();
        vm.Supervisor.Messages.CollectionChanged += (_, e) =>
        {
            if (e.Action == System.Collections.Specialized.NotifyCollectionChangedAction.Add)
                ScrollToEndIfPinned(GeneralList);
        };
        vm.NeedsYou.PropertyChanged += (_, _) => SyncNeedsYou();
        vm.NeedsYou.Items.CollectionChanged += (_, _) => SyncNeedsYou();
        vm.AgentChat.PropertyChanged += (_, _) => SyncAgent();
        vm.AgentChat.Messages.CollectionChanged += (_, e) =>
        {
            if (e.Action == System.Collections.Specialized.NotifyCollectionChangedAction.Add)
                ScrollToEndIfPinned(AgentList);
        };
        vm.AgentChat.ModelOptions.CollectionChanged += (_, _) => SyncAgent();
        vm.Models.PropertyChanged += (_, _) => SyncModels();
        vm.NeedsYou.Confirm = ConfirmAsync;
        Sync(null);
        SyncSupervisor();
        SyncNeedsYou();
        SyncAgent();
        SyncModels();
    }

    // ---------- view-model → controls ----------

    private void Sync(string? property)
    {
        if (ViewModel is not { } vm) return;
        StatusLabel.Text = Ui.StatusText(vm.Status, vm.HubLabel) + (vm.StatusDetail is { } d && vm.Status != ConnectionStatus.Connected ? " · " + d : "");
        StatusDot.Fill = Ui.StatusBrush(vm.Status);
        var showSetup = vm.NeedsSetup && vm.Status != ConnectionStatus.Connecting;
        if (showSetup) SetupOverlay.Visibility = Visibility.Visible;
        else if (property is nameof(MainViewModel.Status) && vm.Status == ConnectionStatus.Connected) SetupOverlay.Visibility = Visibility.Collapsed;
        CloseSetup.Visibility = Ui.Show(vm.Client is not null && !vm.NeedsSetup);
        PairError.Text = vm.PairingError ?? (vm.Status is ConnectionStatus.Unreachable or ConnectionStatus.Unauthorized ? vm.StatusDetail : null) ?? "";
        PairButton.IsEnabled = UseLocalButton.IsEnabled = vm.Status != ConnectionStatus.Connecting;
        var localSetup = vm.Status == ConnectionStatus.SetupRequired && vm.Client?.Connection.Mode == HubAuthMode.LocalOwner;
        OpenLocalSetup.Visibility = Ui.Show(localSetup);
        UseLocalButton.Content = localSetup ? "Check again after setup" : "Use OpenAGI on this PC";
        if (property == nameof(MainViewModel.Client) && vm.AgentChat.Session is null)
        {
            GeneralPane.Visibility = Visibility.Visible;
            AgentPane.Visibility = Visibility.Collapsed;
        }
    }

    private void SyncSupervisor()
    {
        if (ViewModel?.Supervisor is not { } s) return;
        StreamingText.Text = s.StreamingText;
        StreamingPanel.Visibility = Ui.ShowText(s.StreamingText);
        TurnStatus.Text = s.TurnStatus ?? "";
        TurnRing.IsActive = s.IsSending || s.TurnStatus is not null;
        GeneralError.Text = s.Error ?? "";
        GeneralError.Visibility = Ui.ShowText(s.Error);
        GeneralSend.IsEnabled = s.CanSend;
        GeneralSend.Content = s.ShouldQueue ? "Queue" : "Send";
        GeneralStop.Visibility = Ui.Show(s.CanStop);
        GeneralStop.IsEnabled = !s.QueueBusy;
        QueueList.IsEnabled = !s.QueueBusy;
        QueuePanel.Visibility = Ui.Show(s.QueueItems.Count > 0);
        QueuePanel.Header = $"Shared queue ({s.QueueItems.Count})";
        QueueError.Text = s.QueueError ?? "";
        QueueError.Visibility = Ui.ShowText(s.QueueError);
        QueueNotice.Text = s.QueueNotice ?? "";
        QueueNotice.Visibility = Ui.ShowText(s.QueueNotice);
        if (GeneralComposer.Text != s.Draft)
        {
            _syncing = true;
            GeneralComposer.Text = s.Draft;
            GeneralComposer.SelectionStart = s.Draft.Length;
            _syncing = false;
        }
        if (s.StreamingText.Length > 0) ScrollToEndIfPinned(GeneralList);
    }

    private void SyncNeedsYou()
    {
        if (ViewModel?.NeedsYou is not { } n) return;
        NeedsYouCount.Text = Ui.CountText(n.Count);
        NeedsYouBadge.Visibility = Ui.ShowCount(n.Count);
        NeedsYouHeader.Text = n.Count > 0 ? $"#needs-you ({n.Count})" : "#needs-you";
        NeedsYouEmpty.Visibility = Ui.Show(n.Count == 0 && n.Error is null);
        NeedsYouError.Text = n.Error ?? "";
        NeedsYouList.IsEnabled = n.BusyId is null;
    }

    private void SyncAgent()
    {
        if (ViewModel?.AgentChat is not { } a) return;
        AgentTitle.Text = a.Title;
        AgentSubtitle.Text = a.Session is { } s ? $"{(s.Project == "general" ? "General" : s.Project)} · {s.State} · {s.Id}" : "";
        AgentNotice.Text = a.Error ?? a.Notice ?? (a.IsLoading ? "Loading…" : "");
        AgentSend.IsEnabled = a.HasSession && !string.IsNullOrWhiteSpace(a.Draft);
        AgentSettingsPanel.Visibility = Ui.Show(a.SettingsAvailable);
        AgentApply.IsEnabled = a.SettingsDirty;
        _syncing = true;
        if (!Equals(AgentModel.SelectedItem, a.SelectedModel)) AgentModel.SelectedItem = a.SelectedModel;
        if (!Equals(AgentEffort.SelectedItem, a.SelectedEffort)) AgentEffort.SelectedItem = a.SelectedEffort;
        if (AgentComposer.Text != a.Draft) AgentComposer.Text = a.Draft;
        _syncing = false;
    }

    private void SyncModels()
    {
        if (ViewModel?.Models is not { } m) return;
        _syncing = true;
        if (!Equals(ModelPicker.SelectedItem, m.Selected)) ModelPicker.SelectedItem = m.Selected;
        if (!Equals(EffortPicker.SelectedItem, m.Effort)) EffortPicker.SelectedItem = m.Effort;
        _syncing = false;
        ModelPicker.IsEnabled = !m.IsSwitching;
        NewSessionModelLabel.Text = $"Model: {m.Selected?.Label ?? "Hub default"} · Effort: {ModelCatalog.EffortLabel(m.Effort)}";
        if (m.Error is { } err) StatusLabel.Text = err;
    }

    private static void ScrollToEnd(ListView list)
    {
        if (list.Items.Count > 0) list.ScrollIntoView(list.Items[^1]);
    }

    private static void ScrollToEndIfPinned(ListView list)
    {
        if (list.Items.Count == 0) return;
        var scrollViewer = FindDescendant<ScrollViewer>(list);
        if (scrollViewer is not null && scrollViewer.ScrollableHeight - scrollViewer.VerticalOffset > 96)
            return;
        list.ScrollIntoView(list.Items[^1]);
    }

    private static T? FindDescendant<T>(DependencyObject root) where T : DependencyObject
    {
        var count = VisualTreeHelper.GetChildrenCount(root);
        for (var i = 0; i < count; i++)
        {
            var child = VisualTreeHelper.GetChild(root, i);
            if (child is T match) return match;
            var nested = FindDescendant<T>(child);
            if (nested is not null) return nested;
        }
        return null;
    }

    // ---------- navigation ----------

    public void ShowGeneral()
    {
        GeneralPane.Visibility = Visibility.Visible;
        AgentPane.Visibility = Visibility.Collapsed;
        GeneralComposer.Focus(FocusState.Programmatic);
    }

    public void ShowNeedsYou()
    {
        if (NeedsYouList.Items.Count > 0) NeedsYouList.ScrollIntoView(NeedsYouList.Items[0]);
    }

    public async Task OpenAgentAsync(SessionBrief session)
    {
        if (ViewModel is null) return;
        GeneralPane.Visibility = Visibility.Collapsed;
        AgentPane.Visibility = Visibility.Visible;
        await ViewModel.AgentChat.OpenAsync(session);
    }

    private void OnShowGeneral(object sender, RoutedEventArgs e) => ShowGeneral();
    private void OnFocusNeedsYou(object sender, RoutedEventArgs e) => ShowNeedsYou();

    private async void OnSidebarClick(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is not SidebarRow row || ViewModel is null) return;
        if (row.Kind == SidebarRowKind.Bucket && row.Bucket is { } b) ViewModel.Workspaces.Toggle(b);
        else if (row.Session is { } s) await OpenAgentAsync(s);
    }

    private void OnSidebarFilter(AutoSuggestBox sender, AutoSuggestBoxTextChangedEventArgs args)
    {
        if (ViewModel is not null) ViewModel.Workspaces.Filter = sender.Text;
    }

    // ---------- #general ----------

    private void OnGeneralDraftChanged(object sender, TextChangedEventArgs e)
    {
        if (!_syncing && ViewModel is not null) ViewModel.Supervisor.Draft = GeneralComposer.Text;
    }

    private async void OnGeneralComposerKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter || IsShiftDown() || ViewModel is null) return;
        e.Handled = true;
        await ViewModel.Supervisor.SendAsync();
    }

    private async void OnGeneralSend(object sender, RoutedEventArgs e)
    {
        if (ViewModel is not null) await ViewModel.Supervisor.SendAsync();
    }

    private void OnGeneralStop(object sender, RoutedEventArgs e) => ViewModel?.Supervisor.StopCommand.Execute(null);

    private async void OnEditQueue(object sender, RoutedEventArgs e)
    {
        if (ViewModel?.Supervisor is not { } vm || sender is not Button { Tag: SupervisorQueueItem item }) return;
        await using var editor = await vm.OpenEditorAsync(item);
        if (editor is null) return;
        var box = new TextBox { Text = item.Text, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MaxHeight = 200, Header = "Queued message" };
        var error = new TextBlock { TextWrapping = TextWrapping.Wrap };
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(box);
        panel.Children.Add(error);
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, Title = "Edit queued message", Content = panel,
            PrimaryButtonText = "Save", CloseButtonText = "Cancel", DefaultButton = ContentDialogButton.Primary
        };
        var renewal = new DispatcherTimer { Interval = TimeSpan.FromSeconds(30) };
        renewal.Tick += async (_, _) =>
        {
            if (!await editor.RenewAsync())
            {
                renewal.Stop();
                error.Text = vm.QueueError ?? "Edit hold lost. Copy your draft and check the queue.";
                dialog.IsPrimaryButtonEnabled = false;
            }
        };
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            var deferral = args.GetDeferral();
            try
            {
                args.Cancel = !await editor.SaveAsync(box.Text);
                if (args.Cancel) error.Text = vm.QueueError ?? "Enter a message before saving.";
            }
            finally { deferral.Complete(); }
        };
        renewal.Start();
        try { await dialog.ShowAsync(); }
        finally { renewal.Stop(); }
    }

    private async void OnSendQueueNow(object sender, RoutedEventArgs e) => await ActOnQueueAsync(sender, SupervisorQueueAction.SendNow);
    private async void OnRunQueueParallel(object sender, RoutedEventArgs e) => await ActOnQueueAsync(sender, SupervisorQueueAction.RunInParallel);
    private async void OnRemoveQueue(object sender, RoutedEventArgs e) => await ActOnQueueAsync(sender, SupervisorQueueAction.Remove);

    private async Task ActOnQueueAsync(object sender, SupervisorQueueAction action)
    {
        if (ViewModel?.Supervisor is { } vm && sender is Button { Tag: SupervisorQueueItem item })
            await vm.UpdateQueueAsync(item, action);
    }

    private async void OnStopQueue(object sender, RoutedEventArgs e)
    {
        if (ViewModel?.Supervisor is { } vm && sender is Button { Tag: SupervisorQueueItem item })
            await vm.StopAsync(item.RequestId);
    }

    // ---------- agent chat ----------

    private void OnAgentDraftChanged(object sender, TextChangedEventArgs e)
    {
        if (!_syncing && ViewModel is not null) ViewModel.AgentChat.Draft = AgentComposer.Text;
    }

    private async void OnAgentComposerKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter || IsShiftDown() || ViewModel is null) return;
        e.Handled = true;
        await ViewModel.AgentChat.SendAsync();
    }

    private async void OnAgentSend(object sender, RoutedEventArgs e)
    {
        if (ViewModel is not null) await ViewModel.AgentChat.SendAsync();
    }

    private void OnAgentModelChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!_syncing && ViewModel is not null) ViewModel.AgentChat.SelectedModel = AgentModel.SelectedItem as string;
    }

    private void OnAgentEffortChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!_syncing && ViewModel is not null) ViewModel.AgentChat.SelectedEffort = AgentEffort.SelectedItem as string;
    }

    private void OnAgentApply(object sender, RoutedEventArgs e) => ViewModel?.AgentChat.ApplySettingsCommand.Execute(null);

    // ---------- models ----------

    private async void OnModelChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_syncing || ViewModel is null || ModelPicker.SelectedItem is not ModelOption option) return;
        if (option == ViewModel.Models.Selected && ViewModel.Models.ActiveLabel == option.Label) return;
        await ViewModel.Models.SelectAsync(option);
    }

    private void OnEffortChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!_syncing && ViewModel is not null && EffortPicker.SelectedItem is string effort) ViewModel.Models.Effort = effort;
    }

    private async void OnStartSession(object sender, RoutedEventArgs e)
    {
        if (ViewModel is null) return;
        ViewModel.NewSessionPrompt = NewSessionPrompt.Text;
        await ViewModel.StartSessionCommand.ExecuteAsync();
        if (string.IsNullOrEmpty(ViewModel.NewSessionPrompt))
        {
            NewSessionPrompt.Text = "";
            NewSessionFlyout.Hide();
        }
    }

    // ---------- #needs-you ----------

    private static T? ContextOf<T>(object sender) where T : class
    {
        for (DependencyObject? d = sender as DependencyObject; d is not null; d = VisualTreeHelper.GetParent(d))
            if (d is FrameworkElement { DataContext: T t }) return t;
        return null;
    }

    private async void OnChoiceClick(object sender, RoutedEventArgs e)
    {
        if (ViewModel is null || (sender as FrameworkElement)?.DataContext is not DecisionChoice choice) return;
        // The choice's DataContext is the choice; walk up past the ItemsControl to the card.
        DecisionItem? item = null;
        for (DependencyObject? d = VisualTreeHelper.GetParent((DependencyObject)sender); d is not null && item is null; d = VisualTreeHelper.GetParent(d))
            if (d is FrameworkElement { DataContext: DecisionItem di }) item = di;
        if (item is null) return;
        if (await ViewModel.NeedsYou.ChooseAsync(item, choice)) await ViewModel.RefreshFleetAsync();
    }

    private void OnAskAboutCard(object sender, RoutedEventArgs e)
    {
        if (ViewModel is null || ContextOf<DecisionItem>(sender) is not { } item) return;
        ViewModel.Supervisor.FocusedCardId = item.Card?.Id;
        ShowGeneral();
        ViewModel.Supervisor.Draft = $"About \"{item.Headline}\": ";
    }

    private async void OnReplyToCard(object sender, RoutedEventArgs e)
    {
        if (ViewModel is null || ContextOf<DecisionItem>(sender) is not { } item) return;
        var box = new TextBox { AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinHeight = 90, PlaceholderText = "Your answer" };
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot,
            Title = item.Headline,
            Content = box,
            PrimaryButtonText = "Send",
            CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Primary,
        };
        if (await dialog.ShowAsync() == ContentDialogResult.Primary && await ViewModel.NeedsYou.ReplyAsync(item, box.Text))
            await ViewModel.RefreshFleetAsync();
    }

    private async void OnDismissCard(object sender, RoutedEventArgs e)
    {
        if (ViewModel is null || ContextOf<DecisionItem>(sender) is not { } item) return;
        if (await ViewModel.NeedsYou.DismissAsync(item)) await ViewModel.RefreshFleetAsync();
    }

    private async Task<bool> ConfirmAsync(string title, string message)
    {
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot,
            Title = title,
            Content = new TextBlock { Text = message, TextWrapping = TextWrapping.Wrap },
            PrimaryButtonText = "Continue",
            CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Close,
        };
        return await dialog.ShowAsync() == ContentDialogResult.Primary;
    }

    // ---------- connection ----------

    private async void OnRefresh(object sender, RoutedEventArgs e)
    {
        if (ViewModel is not null) await ViewModel.RefreshAllAsync(force: true);
    }

    private async void OnConnectLocal(object sender, RoutedEventArgs e)
    {
        if (ViewModel is null) return;
        SetupOverlay.Visibility = Visibility.Visible;
        await ViewModel.ConnectLocalCommand.ExecuteAsync();
        Sync(null);
    }

    private async void OnOpenLocalSetup(object sender, RoutedEventArgs e)
    {
        // Only launch the known loopback setup page; no credentials in the URL.
        if (!await Launcher.LaunchUriAsync(new Uri(HubConnection.LocalBaseUrl, "/setup")))
            PairError.Text = "Open http://127.0.0.1:43210/setup in your browser.";
    }

    private async void OnPair(object sender, RoutedEventArgs e)
    {
        if (ViewModel is null) return;
        ViewModel.PairingInput = PairLink.Text;
        ViewModel.PairingServer = PairServer.Text;
        ViewModel.PairingCode = PairCode.Text;
        await ViewModel.PairCommand.ExecuteAsync();
        Sync(null);
        if (ViewModel.PairingError is null) PairLink.Text = PairCode.Text = "";
    }

    private void OnShowPairing(object sender, RoutedEventArgs e)
    {
        SetupOverlay.Visibility = Visibility.Visible;
        Sync(null);
    }

    private void OnCloseSetup(object sender, RoutedEventArgs e) => SetupOverlay.Visibility = Visibility.Collapsed;

    private async void OnForget(object sender, RoutedEventArgs e)
    {
        if (ViewModel is null) return;
        await ViewModel.ForgetAsync();
        SetupOverlay.Visibility = Visibility.Visible;
    }

    private static bool IsShiftDown() =>
        Microsoft.UI.Input.InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Shift)
            .HasFlag(global::Windows.UI.Core.CoreVirtualKeyStates.Down);
}
