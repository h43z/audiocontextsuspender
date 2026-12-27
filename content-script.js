// AudioContext Suspender
//
// A running AudioContext keeps the audio device open even when it is silent.
// That costs power and makes some speakers hiss. Firefox does not suspend idle
// contexts by itself, so this script does:
//
//   1. Count the sources that are playing in each context.
//   2. When none have played for IDLE_MS, suspend the context, unless a video or
//      audio element is playing.
//   3. When the page starts a new source, resume it.
//
// Runs in the page's own JS world ("world": "MAIN") at document_start, so the
// patches are in place before any page script can use the Web Audio API.
//
// To disable it on a site, run this in the console and reload:
//   localStorage.setItem('disableAudioContextSuspender', 1)
//
// Known limit: currentTime stands still while a context is suspended. A page
// that waits for it to advance before calling start() will not wake up.
(() => {
  // localStorage throws in sandboxed iframes or when storage is blocked
  try {
    if (localStorage.getItem('disableAudioContextSuspender')) return
  } catch {}

  if (typeof AudioContext === 'undefined') return

  // Silence before suspending. Reverb and delay tails keep sounding after their
  // source has ended, so don't make this too short.
  const IDLE_MS = 5000

  const NativeAudioContext = AudioContext
  // Unpatched methods, so our own calls aren't mistaken for the page's
  const { suspend, resume } = NativeAudioContext.prototype

  // The number tells a page's contexts apart
  let lastId = 0
  const log = (s, message) => {
    console.log(`[AudioContext Suspender] #${s.id} ${message}`)
  }

  // AudioContext -> {
  //   id:            number used in the logs
  //   active:        sources started (or scheduled) that have not ended
  //   exempt:        never suspend, see isUntrackable
  //   autoSuspended: suspended by us, not by the page
  //   timer:         pending idle timeout
  // }
  // Weak, so tracking doesn't keep discarded contexts alive.
  const states = new WeakMap()

  // Elements the page has called play() on. Finds those outside the document,
  // such as new Audio(), or inside a shadow root.
  const played = new Set()

  // Is a video or audio element playing with its sound on? It keeps the audio
  // device open anyway, so suspending would save nothing. It can do harm: if the
  // page resumes its context each time, the audio stream is reopened every few
  // seconds, which interrupts the element's sound with some audio drivers.
  const isMediaPlaying = () => {
    for (const media of played) if (media.paused) played.delete(media)
    return [...played, ...document.querySelectorAll('video, audio')]
      .some(media => !media.paused && !media.muted && media.volume > 0)
  }

  const play = HTMLMediaElement.prototype.play
  HTMLMediaElement.prototype.play = function () {
    const result = play.call(this)
    // Drop the ones that have stopped, so they can be garbage collected
    for (const media of played) if (media.paused) played.delete(media)
    played.add(this)
    return result
  }

  // (Re)start the idle countdown, unless something is still playing
  const arm = (ctx, s) => {
    clearTimeout(s.timer)
    if (s.exempt || s.active > 0) return
    s.timer = setTimeout(() => {
      if (s.exempt || s.active > 0 || ctx.state !== 'running') return
      // Check again later
      if (isMediaPlaying()) return arm(ctx, s)
      // Set before suspend() settles, so a start() in the meantime still resumes
      s.autoSuspended = true
      suspend.call(ctx).then(() => log(s, 'auto-suspended'), () => {})
    }, IDLE_MS)
  }

  // Cancel the countdown and resume the context if we suspended it
  const wake = (ctx, s) => {
    clearTimeout(s.timer)
    // The page suspended it (or it is running): not ours to resume
    if (!s.autoSuspended) return
    s.autoSuspended = false
    if (ctx.state !== 'closed') {
      resume.call(ctx).then(() => log(s, 'resumed'), () => {})
    }
  }

  // Begin watching a newly created context
  const track = ctx => {
    const s = { id: ++lastId, active: 0, exempt: false, autoSuspended: false, timer: 0 }
    states.set(ctx, s)
    log(s, 'created')
    // Contexts blocked by the autoplay policy only start running later
    ctx.addEventListener('statechange', () => {
      if (ctx.state === 'running') arm(ctx, s)
    })
    arm(ctx, s)
  }

  // Patch start() on the prototypes, which covers nodes made with ctx.create*()
  // as well as with constructors. AudioBufferSourceNode has its own
  // start(when, offset, duration); oscillators and constant sources inherit theirs.
  for (const proto of [AudioScheduledSourceNode.prototype, AudioBufferSourceNode.prototype]) {
    const start = proto.start
    proto.start = function (...args) {
      // Call it right away, even if suspended: the context's clock is frozen, so
      // the page's times stay correct and playback begins on resume. Errors
      // also reach the page as usual, before we count the source.
      start.apply(this, args)
      const ctx = this.context
      const s = states.get(ctx)
      if (!s) return // not tracked, e.g. OfflineAudioContext
      s.active++
      // Looping sources never end, so they keep the context running
      this.addEventListener('ended', () => {
        s.active--
        arm(ctx, s)
      }, { once: true })
      wake(ctx, s)
    }
  }

  // Media elements, microphones and worklets make sound without start(),
  // so we can't tell when they are idle: leave those contexts alone.
  // A node without inputs that isn't a scheduled source is a media source.
  const isUntrackable = node =>
    (node.numberOfInputs === 0 && !(node instanceof AudioScheduledSourceNode)) ||
    (typeof AudioWorkletNode !== 'undefined' && node instanceof AudioWorkletNode) ||
    (typeof ScriptProcessorNode !== 'undefined' && node instanceof ScriptProcessorNode)

  // Every node has to be connected to be heard, so check for them here
  const connect = AudioNode.prototype.connect
  AudioNode.prototype.connect = function (...args) {
    const result = connect.apply(this, args)
    const s = states.get(this.context)
    if (s && !s.exempt && isUntrackable(this)) {
      s.exempt = true
      log(s, `left alone, uses ${this.constructor.name}`)
      wake(this.context, s)
    }
    return result
  }

  // When the page calls suspend() or resume() itself, its choice wins: clear our
  // flag so that a later start() doesn't undo it.
  for (const [name, native] of [['suspend', suspend], ['resume', resume]]) {
    NativeAudioContext.prototype[name] = function () {
      const s = states.get(this)
      if (s) s.autoSuspended = false
      return native.call(this)
    }
  }

  // Proxy keeps constructor options, prototype, instanceof and subclassing
  const Wrapped = new Proxy(NativeAudioContext, {
    construct(target, args, newTarget) {
      const ctx = Reflect.construct(target, args, newTarget)
      track(ctx)
      return ctx
    }
  })
  // Keep ctx.constructor === AudioContext true
  NativeAudioContext.prototype.constructor = Wrapped
  window.AudioContext = Wrapped
  // Old prefixed alias, still present in Chrome
  if ('webkitAudioContext' in window) window.webkitAudioContext = Wrapped
})()
