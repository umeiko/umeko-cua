using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;

// Show the modal outside the helper, so both pre-dialog tokens still exist.
internal static class ModalFixture
{
    [DllImport("user32")] private static extern bool EnableWindow(IntPtr hwnd, bool enabled);

    [STAThread]
    private static void Main()
    {
        var marker = Environment.GetCommandLineArgs()[0] + ".show";
        var owner = new Window {
            Title = "CUA owner", ShowActivated = false, ShowInTaskbar = false,
            Width = 360, Height = 240, Content = new CheckBox { Content = "Owner checkbox" }
        };
        var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(40) };
        timer.Tick += delegate {
            if (!File.Exists(marker)) return;
            timer.Stop();
            var close = new Button { Content = "Dismiss", Width = 120, Height = 32 };
            var popup = new Window {
                Title = "CUA modal", Owner = owner, WindowStartupLocation = WindowStartupLocation.CenterOwner,
                Width = 300, Height = 180, Content = close, ShowInTaskbar = false
            };
            close.Click += delegate { popup.Close(); };
            popup.ShowDialog();
            owner.Title = "CUA resumed";
            // A disabled window with no trusted popup must not accept input.
            var disable = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(40) };
            disable.Tick += delegate {
                if (File.Exists(marker)) return;
                disable.Stop();
                EnableWindow(new WindowInteropHelper(owner).Handle, false);
                owner.Title = "CUA disabled";
            };
            disable.Start();
        };
        timer.Start();
        new Application().Run(owner);
    }
}
