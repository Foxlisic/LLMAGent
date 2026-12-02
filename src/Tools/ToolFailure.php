<?php

declare(strict_types=1);

namespace LocAI\Tools;

/** Ошибка вызова инструмента: её текст уходит модели, а не пользователю */
final class ToolFailure extends \RuntimeException
{
}
