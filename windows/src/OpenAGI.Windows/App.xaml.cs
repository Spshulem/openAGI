using System.Text.Json;
using Microsoft.UI.Xaml;

namespace OpenAGI.Windows;

public partial class App : Application
{
    private MainWindow? _window;

    public App()
    {
        InitializeComponent();
        UnhandledException += (_, e) =>
        {
            SelfTest.Fail("unhandled: " + e.Exception);
            e.Handled = !SelfTest.Enabled;
        };
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        SelfTest.Parse(Environment.GetCommandLineArgs());
        _window = new MainWindow();
        _window.Activate();
        if (SelfTest.Enabled) _window.RunSelfTest();
        else _window.StartHub();
    }
}

/// `OpenAGI.exe --self-test [--self-test-output=path]` — used by CI on windows-latest:
/// boots WinUI, inflates every XAML view against canned data, writes a JSON report and exits
/// (0 = ok). Proves the published self-contained build actually runs.
internal static class SelfTest
{
    public static bool Enabled { get; private set; }
    public static string? Output { get; private set; }
    private static readonly List<string> Checks = [];

    public static void Parse(string[] argv)
    {
        Enabled = argv.Contains("--self-test");
        Output = argv.FirstOrDefault(a => a.StartsWith("--self-test-output=", StringComparison.Ordinal))?["--self-test-output=".Length..];
    }

    public static void Pass(string check) => Checks.Add(check);

    public static void Finish(bool ok, string? error = null)
    {
        var report = JsonSerializer.Serialize(new { ok, checks = Checks, error, version = typeof(App).Assembly.GetName().Version?.ToString() });
        if (Output is { Length: > 0 } path) File.WriteAllText(path, report);
        Console.WriteLine(report);
        Environment.Exit(ok ? 0 : 1);
    }

    public static void Fail(string error)
    {
        if (Enabled) Finish(false, error);
    }
}
