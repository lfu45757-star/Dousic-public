using System.Text.Json;
using Microsoft.Web.WebView2.Wpf;

namespace Dousic;

internal sealed partial class DouyinPane
{
    // One temporary, muted view in the existing WebView2 environment. Resolve
    // the next card only. Never click Play, open a media URL or cache audio.
    private sealed class Preparation(MusicPlayback target)
    {
        public MusicPlayback Target { get; } = target;
        public WebView2CompositionControl View { get; } = new() { IsHitTestVisible = false, Focusable = false };
        public bool Ready { get; set; }
        public bool Searching { get; set; }
        public CancellationTokenSource Stop { get; } = new();
    }

    private Preparation? pending;
    internal bool HasPreparedFixture => smokeFixture && pending is { Ready: true };

    internal void CancelPreparation()
    {
        if (pending is not { } work) return;
        pending = null;
        Metrics.Write(work.Ready ? "prepare released" : "prepare cancelled");
        work.Stop.Cancel();
        work.Stop.Dispose();
        browserHost.Children.Remove(work.View);
        work.View.Dispose();
    }

    internal void PrepareNext(MusicPlayback next)
    {
        if (closed || !MusicMode || IsSyncActive || IsPageShown || environment is null ||
            playerState.Phase != "playing" || playerMusic?.RequestId != next.RequestId ||
            playerMusic.Id == next.Id || pending?.Target == next) return;
        CancelPreparation();
        var memory = GC.GetGCMemoryInfo();
        if (memory.HighMemoryLoadThresholdBytes > 0 &&
            memory.MemoryLoadBytes + 512L * 1024 * 1024 >= memory.HighMemoryLoadThresholdBytes)
        {
            Metrics.Write("prepare skipped-memory");
            return;
        }
        _ = PrepareAsync(next);
    }

    private async Task PrepareAsync(MusicPlayback next)
    {
        Preparation? work = null;
        try
        {
            work = new Preparation(next);
            pending = work;
            var token = work.Stop.Token;
            var view = work.View;
            Metrics.Write("prepare start");
            browserHost.Children.Insert(0, view);
            browserHost.UpdateLayout();
            if (!await InitializeViewAsync(view, environment!) || pending != work) return;
            var core = view.CoreWebView2;
            core.IsMuted = true;
            core.Navigate(favorites);
            var located = false;
            var primed = false;
            var rewind = true;
            var opened = false;
            int tabs = 0, idle = 0, delay = 150;
            var clock = System.Diagnostics.Stopwatch.StartNew();
            while (clock.Elapsed < TimeSpan.FromSeconds(11))
            {
                await Task.Delay(delay, token);
                delay = 230;
                if (!IsProfilePage(core.Source)) continue;
                var args = JsonSerializer.Serialize(new
                {
                    playback = TrackQuery(next), highlight = !located,
                    rewind, advance = !rewind, prime = !primed,
                    allowOpen = tabs < 4, allowFavorites = !opened
                });
                var raw = await core.ExecuteScriptAsync(InvokeReader(args)).WaitAsync(TimeSpan.FromSeconds(2), token);
                token.ThrowIfCancellationRequested();
                using var doc = JsonDocument.Parse(raw);
                var result = doc.RootElement;
                if (result.ValueKind != JsonValueKind.Object) continue;
                switch (ReadText(result, "status"))
                {
                    case "opening-favorites": opened = true; break;
                    case "opening": tabs++; delay = 700; break;
                    case "priming": primed = true; break;
                    case "play-located": located = true; delay = 100; break;
                    case "play-control" when located:
                        work.Ready = true;
                        Metrics.Write("prepare ready");
                        return;
                    case "play-search":
                        work.Searching = true;
                        located = rewind = false;
                        if (result.TryGetProperty("moved", out var moved) && moved.ValueKind == JsonValueKind.True)
                        {
                            idle = 0;
                            delay = 85;
                        }
                        else if (++idle >= 5) return;
                        break;
                    case "play-manual" when ++idle < 3: located = false; break;
                    case "play-manual" or "play-ambiguous" or "needs-login" or "verification" or "empty":
                        return;
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception) { if (work == pending) Metrics.Write("prepare unavailable"); }
        finally
        {
            if (work is { Ready: false } && work == pending) CancelPreparation();
        }
    }

    private bool AdoptPrepared(MusicPlayback next, out bool located)
    {
        located = false;
        // A partial search is useful only after a natural end. A manual skip
        // may take a fully verified standby for the exact same queue target.
        if (pending is not { } work ||
            (!work.Ready && !(work.Searching && next.Automatic && playerState.Phase == "ended")) ||
            work.Target.RequestId != playerMusic?.RequestId || work.Target.Id != next.Id ||
            work.Target.Title != next.Title || work.Target.Author != next.Author ||
            work.Target.DurationSeconds != next.DurationSeconds || work.Target.CoverKey != next.CoverKey ||
            work.View.CoreWebView2 is not { } core || !IsProfilePage(core.Source) || core.IsDocumentPlayingAudio)
            return false;

        // Do not reuse a cached click point. PlayMusicAsync reads the live card
        // and checks the control again before unmuting the promoted view.
        located = work.Ready;
        pending = null;
        work.Stop.Cancel();
        work.Stop.Dispose();
        var previous = browser;
        browser = work.View;
        browser.IsHitTestVisible = browser.Focusable = true;
        currentNavigation = null;
        refreshPending = navigationFailed = false;
        browserHost.Children.Remove(previous);
        previous.Dispose();
        Metrics.Write(located ? "prepare adopted" : "prepare continued");
        return true;
    }
}
