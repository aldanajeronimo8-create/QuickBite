type QuickBiteLogoProps = { className?: string; imageClassName?: string; alt?: string };

/** Ritena's official owl-and-coffee shield mark. */
export function QuickBiteLogo({ className = '', imageClassName = '', alt = 'Ritena' }: QuickBiteLogoProps) {
  return (
    <span
      role="img"
      aria-label={alt}
      className={`qb-logo inline-flex aspect-square size-auto max-h-14 max-w-14 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-white p-0.5 shadow-none ${className}`}
    >
      <img
        src="/ritena-icon.png"
        alt=""
        aria-hidden="true"
        draggable={false}
        className={`block h-full w-full max-h-14 max-w-14 object-contain ${imageClassName}`}
      />
    </span>
  );
}
