using System;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

// No guest application, real input or desktop capture is involved.
internal static class WpfFixture
{
    [STAThread]
    private static void Main()
    {
        var panel = new StackPanel();
        var window = new Window {
            ShowActivated = false, ShowInTaskbar = false, Title = "CUA WPF",
            Content = panel, Width = 320, Height = 240
        };
        var editor = new TextBox();
        AutomationProperties.SetName(editor, "WPF editor");
        var locked = new TextBox { IsReadOnly = true };
        AutomationProperties.SetName(locked, "WPF read only");
        var apply = new Button { Content = "Apply" };
        AutomationProperties.SetName(apply, "WPF apply");
        apply.Click += delegate { window.Title = "WPF applied " + editor.Text; };
        panel.Children.Add(editor);
        panel.Children.Add(locked);
        panel.Children.Add(apply);
        panel.Children.Add(new CheckBox { Content = "Fixture option" });
        var items = new ListBox();
        items.Items.Add("First item");
        items.Items.Add("Second item");
        panel.Children.Add(items);
        new Application().Run(window);
    }
}
