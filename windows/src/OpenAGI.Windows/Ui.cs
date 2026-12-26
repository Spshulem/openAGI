using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;
using OpenAGI.Core.ViewModels;
using Windows.UI;

namespace OpenAGI.Windows;

/// Pure helpers for {x:Bind} function bindings.
public static class Ui
{
    public static Visibility Show(bool value) => value ? Visibility.Visible : Visibility.Collapsed;
    public static Visibility Hide(bool value) => value ? Visibility.Collapsed : Visibility.Visible;
    public static Visibility ShowText(string? value) => string.IsNullOrWhiteSpace(value) ? Visibility.Collapsed : Visibility.Visible;
    public static Visibility ShowCount(int value) => value > 0 ? Visibility.Visible : Visibility.Collapsed;
    public static string CountText(int value) => value > 99 ? "99+" : value.ToString();

    public static HorizontalAlignment Align(bool mine) => mine ? HorizontalAlignment.Right : HorizontalAlignment.Left;
    public static Thickness Indent(int depth) => new(12 + depth * 14, 2, 8, 2);
    public static double Opacity(bool pending) => pending ? 0.6 : 1.0;

    public static string StatusText(ConnectionStatus s, string hub) => s switch
    {
        ConnectionStatus.Connected => $"Connected · {hub}",
        ConnectionStatus.Connecting => "Connecting…",
        ConnectionStatus.Unreachable => $"Can't reach {hub} — retrying",
        ConnectionStatus.SetupRequired => "Model setup required",
        ConnectionStatus.Unauthorized => "Not authorised — pair again",
        _ => "Not connected",
    };

    private static readonly SolidColorBrush ConnectedBrush = new(Color.FromArgb(255, 46, 160, 67));
    private static readonly SolidColorBrush AmberBrush = new(Color.FromArgb(255, 245, 165, 36));
    private static readonly SolidColorBrush RedBrush = new(Color.FromArgb(255, 218, 54, 51));
    private static readonly SolidColorBrush PurpleBrush = new(Color.FromArgb(255, 130, 80, 223));
    private static readonly SolidColorBrush GrayBrush = new(Color.FromArgb(255, 128, 128, 128));

    public static Brush StatusBrush(ConnectionStatus s) => s switch
    {
        ConnectionStatus.Connected => ConnectedBrush,
        ConnectionStatus.Connecting => AmberBrush,
        _ => RedBrush,
    };

    /// Bucket dot colour matching the Mac sidebar.
    public static Brush BucketBrush(string id) => id switch
    {
        "needsInput" => AmberBrush,
        "failed" => RedBrush,
        "readyToReview" => PurpleBrush,
        "working" => ConnectedBrush,
        _ => GrayBrush,
    };
}
