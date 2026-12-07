/**
 * Знак «Шара» — новый лого (public/icons/shar-logo.svg): одна монохромная форма, поэтому красим его
 * цветом текста через маску, а не картинкой. Так он сам подстраивается под тему (светлая — тёмный,
 * тёмная — светлый) и под фирменный акцент там, где знак стоит рядом с названием.
 */
export default function SharMark({ size = 24 }: { size?: number; busy?: boolean }) {
  return (
    <span className="nx-mark" style={{ width: size, height: size }} aria-hidden="true">
      <span className="nx-mark-glyph" />
    </span>
  );
}
