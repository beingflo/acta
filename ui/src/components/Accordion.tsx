import { createSignal, Show, type JSX } from 'solid-js'

/**
 * A collapsible group of dashboard tiles, closed by default.
 *
 * The children are a thunk rather than plain JSX so that a collapsed accordion
 * never creates its tiles: a TimeSeriesTile starts querying when it mounts, so
 * hiding one with CSS would still issue every request. Closing disposes the
 * tiles again and stops their polling.
 */
export default function Accordion(props: {
  title: string
  /** Quiet hint at the right end of the header, such as the chart count. */
  note?: string
  children: () => JSX.Element
}) {
  const [open, setOpen] = createSignal(false)

  return (
    <section class="accordion">
      <button
        type="button"
        class="accordion-header"
        aria-expanded={open()}
        onClick={() => setOpen((value) => !value)}
      >
        <svg class="accordion-chevron" viewBox="0 0 12 12" aria-hidden="true">
          <path d={open() ? 'M2 3.5 6 7.5 10 3.5' : 'M3.5 2 7.5 6 3.5 10'} />
        </svg>
        <span class="accordion-title">{props.title}</span>
        <Show when={props.note}>
          <span class="accordion-note">{props.note}</span>
        </Show>
      </button>
      <Show when={open()}>
        <div class="accordion-body">{props.children()}</div>
      </Show>
    </section>
  )
}
