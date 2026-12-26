using System;
using System.Drawing;
using System.Windows.Forms;

// Two overlapping windows of the same executable exercise both client isolation
// and wrong-window rejection without requiring a user's application or focus.
internal sealed class Fixture : Form
{
    protected override bool ShowWithoutActivation { get { return true; } }

    private static bool noActivate;
    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            if (noActivate) parameters.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
            return parameters;
        }
    }

    private bool stallOnPrint;

    protected override void WndProc(ref Message message)
    {
        // Only the opt-in fixture can block, and only after its Apply action.
        if (stallOnPrint && (message.Msg == 0x0317 || message.Msg == 0x0318))
        {
            stallOnPrint = false;
            Text = "CUA blocked";
            System.Threading.Thread.Sleep(15000);
        }
        base.WndProc(ref message);
    }

    private Fixture(bool cover, bool testTimeout = false)
    {
        Text = cover ? "CUA cover" : "CUA target";
        StartPosition = FormStartPosition.Manual;
        Location = new Point(75, 75);
        ClientSize = new Size(420, 260);
        BackColor = cover ? Color.Magenta : Color.Lime;
        ShowInTaskbar = false;
        AutoScaleMode = AutoScaleMode.None;
        if (cover) return;
        var editor = new TextBox { AccessibleName = "Public editor", Bounds = new Rectangle(20, 20, 320, 30) };
        var password = new TextBox { AccessibleName = "Secret editor", PasswordChar = '*',
            Text = "must-never-appear", Bounds = new Rectangle(20, 60, 320, 30) };
        var button = new Button { Text = "Apply", Bounds = new Rectangle(20, 105, 160, 40),
            UseVisualStyleBackColor = true };
        int count = 0;
        // Distinguish a delivered mouse message from an actual button action.
        button.MouseUp += delegate {
            if (count == 1) Text = "Button received up without Apply";
        };
        button.Click += delegate { stallOnPrint = testTimeout; Text = "Applied " + (++count) + " " + editor.Text; };
        KeyPreview = true;
        KeyPress += delegate(object sender, KeyPressEventArgs args) { Text = "Character " + (int)args.KeyChar; };
        KeyDown += delegate(object sender, KeyEventArgs args) { if (args.KeyCode == Keys.K) { Text = "Key K"; args.SuppressKeyPress = true; } };
        var option = new CheckBox { Text = "Fixture option", Bounds = new Rectangle(20, 155, 145, 26) };
        var items = new ListBox { Bounds = new Rectangle(180, 152, 130, 76) };
        items.Items.AddRange(new object[] { "First item", "Second item" });
        Controls.AddRange(new Control[] { editor, password, button, option, items });
        var overlay = new Fixture(true);
        option.CheckedChanged += delegate { overlay.BackColor = option.Checked ? Color.Black : Color.Magenta; };
        MouseWheel += delegate(object sender, MouseEventArgs args) { overlay.Hide(); Text = "Wheel " + args.Delta; };
        Shown += delegate { overlay.Show(this); };
    }

    [STAThread]
    private static void Main(string[] args)
    {
        noActivate = Array.IndexOf(args, "--no-activate") >= 0;
        Application.EnableVisualStyles();
        Application.Run(new Fixture(false, args.Length == 1 && args[0] == "--stall-on-apply"));
    }
}
