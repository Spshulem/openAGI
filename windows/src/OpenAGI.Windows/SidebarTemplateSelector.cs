using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using OpenAGI.Core.ViewModels;

namespace OpenAGI.Windows;

public sealed partial class SidebarTemplateSelector : DataTemplateSelector
{
    public DataTemplate? Bucket { get; set; }
    public DataTemplate? Project { get; set; }
    public DataTemplate? Theme { get; set; }
    public DataTemplate? Session { get; set; }
    public DataTemplate? Empty { get; set; }

    protected override DataTemplate? SelectTemplateCore(object item) => (item as SidebarRow)?.Kind switch
    {
        SidebarRowKind.Bucket => Bucket,
        SidebarRowKind.Project => Project,
        SidebarRowKind.Theme => Theme,
        SidebarRowKind.Session => Session,
        _ => Empty,
    };

    protected override DataTemplate? SelectTemplateCore(object item, DependencyObject container) => SelectTemplateCore(item);
}
