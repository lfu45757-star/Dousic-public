using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using Drawing = System.Drawing;
using Forms = System.Windows.Forms;

namespace Dousic;

internal sealed partial class LibraryWindow
{
    private Forms.NotifyIcon? tray;
    private System.Drawing.Icon? trayIcon;
    private bool quitting;
    private bool testTrayClose;

    // Keep native snap, maximize, resizing, keyboard controls and accessibility.
    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(nint hwnd, int attribute, ref int value, int size);

    private bool lightTheme;

    private void ApplyTheme(bool light)
    {
        lightTheme = light;
        Background = new System.Windows.Media.SolidColorBrush(light
            ? System.Windows.Media.Color.FromRgb(250, 249, 249)
            : System.Windows.Media.Color.FromRgb(23, 24, 33));
        MatchTitleBar();
        if (tray?.ContextMenuStrip is { } menu) StyleTray(menu);
    }

    private void MatchTitleBar()
    {
        if (SystemParameters.HighContrast) return;
        var handle = new WindowInteropHelper(this).Handle;
        void Set(int attribute, int value) => DwmSetWindowAttribute(handle, attribute, ref value, sizeof(int));
        Set(20, lightTheme ? 0 : 1); // DWMWA_USE_IMMERSIVE_DARK_MODE
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return;
        Set(34, -2);       // DWMWA_BORDER_COLOR: no contrasting outline
        Set(35, lightTheme ? 0xf9f9fa : 0x211817); // DWMWA_CAPTION_COLOR (COLORREF)
        Set(36, lightTheme ? 0x2a2120 : 0xedf5f7); // DWMWA_TEXT_COLOR
    }

    // Only the library owns queue order and shuffle history. Mirror its enabled
    // buttons, then route actions back through the same transport handlers.
    private string trayControls = "000";

    private bool ReadTrayControls(string message)
    {
        const string prefix = "\"tray-controls:";
        if (!message.StartsWith(prefix, StringComparison.Ordinal)) return false;
        if (message.Length == prefix.Length + 4 && message[^1] == '"'
            && message[^4] is '0' or '1' && message[^3] is '0' or '1' or '2' && message[^2] is '0' or '1')
        {
            trayControls = message[^4..^1];
            UpdateTray();
        }
        return true;
    }

    private void UpdateTray()
    {
        if (tray?.ContextMenuStrip is not { } menu) return;
        menu.Items["prev"]!.Enabled = trayControls[0] == '1';
        menu.Items["toggle"]!.Enabled = trayControls[1] != '0';
        menu.Items["toggle"]!.Text = trayControls[1] switch { '1' => "暂停", '2' => "继续播放", _ => "播放 / 暂停" };
        menu.Items["next"]!.Enabled = trayControls[2] == '1';
    }

    private void StyleTray(Forms.ContextMenuStrip menu)
    {
        if (SystemParameters.HighContrast) return;
        menu.BackColor = lightTheme ? Drawing.Color.White : Drawing.Color.FromArgb(31, 32, 43);
        menu.ForeColor = lightTheme ? Drawing.Color.FromArgb(32, 33, 42) : Drawing.Color.FromArgb(248, 245, 242);
        menu.Renderer = new TrayRenderer(lightTheme);
    }

    private Forms.ContextMenuStrip BuildTrayMenu()
    {
        var menu = new Forms.ContextMenuStrip { ShowImageMargin = false };
        StyleTray(menu);
        void Add(string key, string label, Action action)
        {
            var item = menu.Items.Add(label, null, (_, _) => action());
            item.Name = key;
            item.Padding = new Forms.Padding(32, 8, 18, 8);
        }
        void Transport(string command)
        {
            if (exitRequested || quitting || douyin?.IsSyncActive == true) return;
            Send(new { type = "dousic-transport", command, requestId = currentPlaybackRequest });
        }
        Add("restore", "打开 Dousic", RestoreWindow);
        menu.Items.Add(new Forms.ToolStripSeparator());
        Add("prev", "上一首", () => Transport("prev"));
        Add("toggle", "播放 / 暂停", () => Transport("toggle"));
        Add("next", "下一首", () => Transport("next"));
        menu.Items.Add(new Forms.ToolStripSeparator());
        Add("exit", "退出 Dousic", () => Dispatcher.BeginInvoke(Quit));
        return menu;
    }

    private sealed class TrayRenderer(bool light) : Forms.ToolStripRenderer
    {
        protected override void OnRenderToolStripBackground(Forms.ToolStripRenderEventArgs e)
            => e.Graphics.Clear(e.ToolStrip.BackColor);

        protected override void OnRenderSeparator(Forms.ToolStripSeparatorRenderEventArgs e)
        {
            using var pen = new Drawing.Pen(light ? Drawing.Color.FromArgb(229, 227, 232) : Drawing.Color.FromArgb(58, 58, 72));
            int y = e.Item.Height / 2;
            e.Graphics.DrawLine(pen, 12, y, e.Item.Width - 12, y);
        }

        protected override void OnRenderMenuItemBackground(Forms.ToolStripItemRenderEventArgs e)
        {
            if (!e.Item.Selected || !e.Item.Enabled) return;
            using var brush = new Drawing.SolidBrush(light ? Drawing.Color.FromArgb(255, 240, 243) : Drawing.Color.FromArgb(73, 46, 62));
            using var path = new Drawing.Drawing2D.GraphicsPath();
            var box = new Drawing.Rectangle(5, 2, e.Item.Width - 10, e.Item.Height - 4);
            path.AddRoundedRectangle(box, new Drawing.Size(9, 9));
            var state = e.Graphics.Save();
            e.Graphics.SmoothingMode = Drawing.Drawing2D.SmoothingMode.AntiAlias;
            e.Graphics.FillPath(brush, path);
            e.Graphics.Restore(state);
        }

        protected override void OnRenderItemText(Forms.ToolStripItemTextRenderEventArgs e)
        {
            var accent = light ? Drawing.Color.FromArgb(187, 42, 80) : Drawing.Color.FromArgb(255, 159, 177);
            var color = !e.Item.Enabled ? Drawing.Color.FromArgb(146, 146, 161)
                : e.Item.Selected ? accent : e.Item.ForeColor;
            var glyph = e.Item.Name switch
            {
                "restore" => "\uE8A7", "prev" => "\uE892", "next" => "\uE893",
                "toggle" => e.Item.Text == "暂停" ? "\uE769" : "\uE768", _ => "\uE7E8"
            };
            using var icons = new Drawing.Font("Segoe MDL2 Assets", 10);
            int gutter = Math.Max(36, e.Item.Height + 4);
            const Forms.TextFormatFlags flags = Forms.TextFormatFlags.NoPrefix | Forms.TextFormatFlags.VerticalCenter | Forms.TextFormatFlags.SingleLine;
            Forms.TextRenderer.DrawText(e.Graphics, glyph, icons, new Drawing.Rectangle(4, 0, gutter, e.Item.Height),
                e.Item.Enabled ? accent : color, flags | Forms.TextFormatFlags.HorizontalCenter);
            Forms.TextRenderer.DrawText(e.Graphics, e.Text, e.TextFont, new Drawing.Rectangle(gutter + 4, 0, e.Item.Width - gutter - 8, e.Item.Height),
                color, flags | Forms.TextFormatFlags.Left);
        }
    }

    private bool EnsureTray()
    {
        if (tray != null) return tray.Visible;
        try
        {
            if (Environment.ProcessPath is { } path)
                trayIcon = System.Drawing.Icon.ExtractAssociatedIcon(path);
            tray = new Forms.NotifyIcon
            {
                Icon = trayIcon ?? System.Drawing.SystemIcons.Application,
                Text = "Dousic · 单击打开，右键控制播放",
                ContextMenuStrip = BuildTrayMenu()
            };
            UpdateTray();
            tray.MouseClick += (_, e) =>
            {
                if (e.Button == Forms.MouseButtons.Left) RestoreWindow();
            };
            tray.Visible = true;
            return true;
        }
        catch (Exception e) when (e is InvalidOperationException
            or ArgumentException or System.IO.IOException or ExternalException)
        {
            // Do not strand a hidden process if the tray is unavailable.
            DisposeTray();
            return false;
        }
    }

    // A hidden WPF visual stops WebView2's scroll/layout callbacks. Keep only
    // the music pane laid out in a noninteractive host while the UI is in the tray.
    private Window? playbackHost;

    private void HideToTray()
    {
        if (douyin is { MusicMode: true } pane && playbackHost?.Content is null)
        {
            var width = Math.Max(650, views.ActualWidth);
            var height = Math.Max(500, views.ActualHeight);
            playbackHost ??= new Window
            {
                ShowActivated = false, ShowInTaskbar = false, Focusable = false, IsHitTestVisible = false,
                WindowStyle = WindowStyle.None, ResizeMode = ResizeMode.NoResize, Opacity = 0,
            };
            try
            {
                playbackHost.Width = width;
                playbackHost.Height = height;
                playbackHost.Left = SystemParameters.VirtualScreenLeft - width - 32;
                playbackHost.Top = SystemParameters.VirtualScreenTop;
                views.Children.Remove(pane);
                playbackHost.Content = pane;
                playbackHost.Show();
            }
            catch (InvalidOperationException) { ReleasePlaybackHost(); return; }
        }
        Hide();
        Metrics.Write("tray hidden");
    }

    private void ReleasePlaybackHost()
    {
        if (playbackHost is not { Content: not null } host) return;
        host.Content = null;
        if (douyin is { } pane && !views.Children.Contains(pane)) views.Children.Insert(0, pane);
        // A WebView created in the tray can still depend on this native
        // window after reparenting. Keep it until the player is disposed.
        host.Hide();
    }

    internal void RestoreWindow()
    {
        if (quitting || exitRequested) return;
        ReleasePlaybackHost();
        if (!IsVisible) Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        if (!smoke) Activate();
        Metrics.Write("tray restored");
    }

    private void Quit()
    {
        Metrics.Write("quit requested");
        quitting = true;
        Close();
    }

    private void DisposeTray()
    {
        ReleasePlaybackHost();
        playbackHost?.Close();
        playbackHost = null;
        if (tray != null)
        {
            tray.Visible = false;
            tray.ContextMenuStrip?.Dispose();
            tray.Dispose();
            tray = null;
        }
        trayIcon?.Dispose();
        trayIcon = null;
    }
}
