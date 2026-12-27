# AudioContext Suspender

A Firefox extension that suspends a website's `AudioContext` when it isn't playing anything, and resumes it when it is.

## Why

Many websites create an `AudioContext` and never suspend it. Firefox then keeps the audio device open, even when the page is silent. That wastes power (about 1.5 W on my laptop) and makes some speakers emit a faint white noise.

The full story: https://b.43z.one/2025-02-12/

## Install

Get it from [addons.mozilla.org](https://addons.mozilla.org/en-US/firefox/addon/audiocontext-suspender/). Version 1.5 and later need Firefox 128 or newer.

To run it from source, open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on** and choose `manifest.json`. `sh create-extension.sh` builds the zip.

## How it works

The content script wraps the Web Audio API before the page can use it:

1. It counts the sounds playing in each `AudioContext`.
2. Five seconds after the last one has ended, it suspends the context.
3. When the page starts another sound, it resumes the context.

If the page suspends a context itself, the extension doesn't resume it.

While a video or audio element is playing with its sound on, nothing is suspended. The element keeps the audio device open anyway.

What it does is logged to the page's console:

```
[AudioContext Suspender] #1 created
[AudioContext Suspender] #1 auto-suspended
[AudioContext Suspender] #1 resumed
[AudioContext Suspender] #2 left alone, uses MediaElementAudioSourceNode
```

## Limitations

- Contexts that use media elements, media streams (such as a microphone), worklets or script processors are never suspended, because the extension can't tell when they are idle.
- A video playing in another frame or tab isn't noticed, so contexts are still suspended meanwhile.
- Silent sounds, such as a muted loop, count as playing.
- An echo or reverb that lasts more than five seconds after its sound has ended is cut off.
- A context's clock stops while it is suspended. A page that waits for the clock before starting a sound may stay silent.

## Disable it on a website

Run this in the page's console and reload:

```js
localStorage.setItem('disableAudioContextSuspender', 1)
```

To enable it again:

```js
localStorage.removeItem('disableAudioContextSuspender')
```

## Test

Start a web server in this folder:

```sh
python3 -m http.server   # Linux, macOS
py -m http.server        # Windows
```

Then open http://localhost:8000/test.html. It has automatic tests, and buttons to try it by hand. Without the extension installed, it tests the local `content-script.js`.

There is also a [minimal test page](https://editor.43z.one/nwwbz/i) that creates an `AudioContext` when you click anywhere.

To check whether the audio device is in use:

```sh
pactl list sinks short   # Linux: should end up SUSPENDED
powercfg /requests       # Windows, as administrator: no audio stream listed
```

## Firefox and Chrome compared

Chrome releases the audio device by itself. After 30 seconds of silence it stops the real audio stream and [sends the silence to a fake output](https://github.com/chromium/chromium/blob/main/media/base/silent_sink_suspender.h) instead. When the page makes a sound again, it goes back to the real one.

| | Firefox | Firefox with this extension | Chrome |
|---|---|---|---|
| Unused context | stays open | released after 5 s | released after 30 s |
| Sound has ended | stays open | released after 5 s | released after 30 s |
| Muted sound still playing | stays open | stays open | released after 30 s |
| `AudioContext.state` when released | - | `suspended` | `running` |
| `currentTime` when released | - | stops | keeps going |

Chrome looks at the actual output, so it also catches muted sounds. And because the context keeps running, websites don't notice. An extension can't switch the output like that, it can only suspend the whole context.

Tested with Firefox 159 and Chrome 159 on Linux with PulseAudio.

## Is this fixed in Firefox?

Not as of Firefox 159 (checked in December 2026): an unused `AudioContext` still keeps the audio device open. Mozilla is working on it:

- [2002450](https://bugzilla.mozilla.org/show_bug.cgi?id=2002450): release the audio output when a context has had no active input for a while (the fix in progress)
- [1771179](https://bugzilla.mozilla.org/show_bug.cgi?id=1771179): `AudioContext` power optimizations
- [1706993](https://bugzilla.mozilla.org/show_bug.cgi?id=1706993): WebAudio API is playing silence all the time
