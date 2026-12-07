/**
 * Знак «Шара» — новый лого (public/icons/shar-logo.svg).
 *
 * Как раньше: обычная картинка в `<img>`. Маску для перекраски я пробовал — в Shar OS она не отрисовалась
 * (в приложении картинка грузится по своему протоколу, и `url()` маски не разрешается), поэтому вернул
 * проверенный путь: показываем файл как есть, он уже фирменного синего.
 */
export default function SharMark({ size = 24 }: { size?: number; busy?: boolean }) {
  return (
    <span className="nx-mark" style={{ width: size, height: size }} aria-hidden="true">
      <img src="/icons/shar-logo.svg" alt="" width={size} height={size} draggable={false} />
    </span>
  );
}
