type QuickBiteLogoProps = {
  className?: string;
  imageClassName?: string;
  alt?: string;
  variant?: 'mark' | 'full';
};

/** Ritena's official owl-and-coffee shield mark or complete wordmark. */
export function QuickBiteLogo({
  className = '',
  imageClassName = '',
  alt = 'Ritena',
  variant = 'mark',
}: QuickBiteLogoProps) {
  const isFull = variant === 'full';

  return (
    <span
      role="img"
      aria-label={alt}
      className={
        isFull
          ? `qb-logo inline-flex shrink-0 items-center justify-center overflow-hidden rounded-xl bg-white p-1 shadow-none ${className}`
          : `qb-logo inline-flex aspect-square size-auto max-h-14 max-w-14 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-white p-0.5 shadow-none ${className}`
      }
    >
      <img
        src={isFull ? '/Dise%C3%B1o%20sin%20t%C3%ADtulo%20(1).png' : '/ritena-icon.png'}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={
          isFull
            ? `block h-full w-full object-contain ${imageClassName}`
            : `block h-full w-full max-h-14 max-w-14 object-contain ${imageClassName}`
        }
      />
    </span>
  );
}
