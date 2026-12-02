import { EarlyAccessLink } from "@/components/c/interest/EarlyAccessLink";

/**
 * Version C: the quiet footer under every /c page, with the "Get early access" link (docs/INTEREST.md).
 * Version D reuses it with `privacy`, which adds a link to /privacy, and its own `note` (iteration 3: D's turbulence
 * history is real); C passes neither, so C is unchanged.
 */
export function Footer({ privacy = false, note }: { privacy?: boolean; note?: string }) {
  return (
    <footer className="border-t border-line/70">
      <div className="mx-auto flex w-full max-w-[1120px] flex-col items-center gap-1 px-4 py-5 text-center text-xs leading-relaxed text-ink-500 sm:px-6 lg:px-8">
        <p>{note ?? "Prototype · all flights, prices and forecasts are illustrative · nothing can be booked"}</p>
        <EarlyAccessLink />
        {privacy ? (
          <a href="/privacy" className="underline underline-offset-2">
            Privacy
          </a>
        ) : null}
      </div>
    </footer>
  );
}
