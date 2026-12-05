<?php
/**
 * Силуэт девушки у моря — по мотивам картинки 1024x1280 (вид со спины).
 * PHP GD: контуры задаются полилиниями (координаты сняты с картинки на глаз),
 * сглаживание — Catmull-Rom. Три вывода: заливка, только контуры, эскиз с фоном.
 */

declare(strict_types=1);

const W = 1024;
const H = 1280;

/* ---------- формы (x,y), координаты в системе исходной картинки ---------- */

$HAIR = [
    [516,440],[562,452],[602,486],[624,528],[636,566],[658,598],[642,628],
    [614,640],[602,668],[562,692],[520,700],[480,692],[452,664],[440,622],
    [430,572],[442,516],[470,472],[494,450],
];

$HAIR_STRANDS = [
    [[600,470],[648,478],[686,500]],
    [[628,532],[676,540],[704,566]],
    [[646,596],[690,610],[706,640]],
    [[560,446],[598,428],[636,432]],
    [[452,486],[420,470],[398,474]],
];

$NECK = [[490,672],[548,672],[554,714],[484,714]];

$TORSO = [
    [404,718],[452,700],[516,694],[582,700],[632,718],
    [648,782],[652,860],[644,922],
    [400,922],[386,860],[384,782],
];

$SLEEVE_L = [
    [404,718],[372,782],[352,860],[344,932],[348,1000],[356,1038],
    [398,1040],[412,1000],[422,932],[428,860],[426,782],
];

$SLEEVE_R = [
    [632,718],[664,782],[684,860],[692,932],[688,1000],[680,1038],
    [638,1040],[624,1000],[614,932],[608,860],[610,782],
];

$HAND_L = [[356,1038],[350,1072],[356,1104],[372,1122],[390,1116],[398,1088],[400,1058],[398,1040]];
$HAND_R = [[680,1038],[686,1072],[680,1104],[664,1122],[646,1116],[638,1088],[636,1058],[638,1040]];

$SKIRT = array_merge(
    [[396,942],[376,1012],[356,1082],[340,1142]],
    /* подол: волнистый край (складки) слева направо */
    [
        [340,1150],[362,1132],[384,1152],[406,1134],[428,1156],[450,1138],
        [472,1160],[494,1142],[516,1162],[538,1144],[560,1160],[582,1142],
        [604,1156],[626,1138],[648,1150],[668,1132],[678,1140],
    ],
    [[692,1062],[686,992],[668,942]]
);

$LEG_L = [[440,1152],[434,1206],[432,1280],[494,1280],[496,1206],[498,1152]];
$LEG_R = [[540,1152],[536,1206],[534,1280],[600,1280],[604,1206],[606,1148]];

$COLLAR = [[430,706],[610,708],[596,772],[560,806],[518,818],[476,802],[444,768]];
$COLLAR_TRIM = [[452,730],[518,796],[588,732]];

$WAIST = [[396,918],[652,918],[656,952],[392,952]];

/* складки юбки: от пояса к подолу */
$PLEATS = [
    [[420,952],[404,1140]], [[452,952],[446,1146]], [[486,952],[486,1150]],
    [[520,952],[526,1152]], [[554,952],[566,1148]], [[588,952],[608,1144]],
    [[620,952],[648,1138]],
];

/* внешний контур фигуры: волосы -> правый бок -> юбка -> подол -> левый бок */
$OUTLINE = array_merge(
    [[516,440],[562,452],[602,486],[624,528],[636,566],[658,598],[642,628],[614,640],[602,668],[562,692]],
    [[632,718],[664,782],[684,860],[692,932],[688,1000],[680,1038],[686,1072],[680,1104],[664,1122]],
    [[678,1140],[692,1062],[686,992],[668,942]],
    [[668,1132],[648,1150],[626,1138],[604,1156],[582,1142],[560,1160],[538,1144],[516,1162],[494,1142],[472,1160],[450,1138],[428,1156],[406,1134],[384,1152],[362,1132],[340,1150]],
    [[340,1142],[356,1082],[376,1012],[396,942]],
    [[356,1038],[350,1072],[356,1104],[372,1122],[390,1116],[398,1088],[400,1058],[398,1040]],
    [[348,1000],[344,932],[352,860],[372,782],[404,718]],
    [[480,692],[452,664],[440,622],[430,572],[442,516],[470,472],[494,450]]
);

/* ---------- графика ---------- */

function canvas(): GdImage
{
    $im = imagecreatetruecolor(W, H);
    imagealphablending($im, true);
    imagesavealpha($im, true);
    imagefill($im, 0, 0, imagecolorallocate($im, 250, 247, 242));
    return $im;
}

/** Точки полилинии сглаженные Catmull-Rom (closed — замкнутый контур). */
function smooth(array $pts, bool $closed = true, int $sub = 12): array
{
    $n = count($pts);
    if ($n < 3) {
        return $pts;
    }
    $out = [];
    $last = $closed ? $n : $n - 1;
    for ($i = 0; $i < $last; $i++) {
        $p0 = $pts[($i - 1 + $n) % $n];
        $p1 = $pts[$i];
        $p2 = $pts[($i + 1) % $n];
        $p3 = $pts[($i + 2) % $n];
        if (!$closed && ($i === 0 || $i === $n - 2)) {
            $p0 = $i === 0 ? $p1 : $p0;
            $p3 = $i === $n - 2 ? $p2 : $p3;
        }
        for ($t = 0; $t < $sub; $t++) {
            $u = $t / $sub; $u2 = $u * $u; $u3 = $u2 * $u;
            $out[] = [
                (int)round(0.5 * (2*$p1[0] + (-$p0[0]+$p2[0])*$u + (2*$p0[0]-5*$p1[0]+4*$p2[0]-$p3[0])*$u2 + (-$p0[0]+3*$p1[0]-3*$p2[0]+$p3[0])*$u3)),
                (int)round(0.5 * (2*$p1[1] + (-$p0[1]+$p2[1])*$u + (2*$p0[1]-5*$p1[1]+4*$p2[1]-$p3[1])*$u2 + (-$p0[1]+3*$p1[1]-3*$p2[1]+$p3[1])*$u3)),
            ];
        }
    }
    if (!$closed) {
        $out[] = $pts[$n - 1];
    }
    return $out;
}

function fillShape(GdImage $im, array $pts, int $fill, ?int $line = null, int $width = 3): void
{
    $s = smooth($pts, true);
    $flat = [];
    foreach ($s as $p) { $flat[] = $p[0]; $flat[] = $p[1]; }
    imagefilledpolygon($im, $flat, $fill);
    if ($line !== null) {
        stroke($im, $s, $line, $width);
    }
}

/** Линия по списку точек (без замыкания). */
function stroke(GdImage $im, array $pts, int $color, int $width = 3): void
{
    $n = count($pts);
    for ($i = 1; $i < $n; $i++) {
        imageline($im, $pts[$i-1][0], $pts[$i-1][1], $pts[$i][0], $pts[$i][1], $color);
    }
    if ($width > 1) {
        for ($k = 1; $k < $width; $k++) {
            for ($i = 1; $i < $n; $i++) {
                imageline($im, $pts[$i-1][0], $pts[$i-1][1] - $k, $pts[$i][0], $pts[$i][1] - $k, $color);
                imageline($im, $pts[$i-1][0] + $k, $pts[$i-1][1], $pts[$i][0] + $k, $pts[$i][1], $color);
            }
        }
    }
}

function dashedLine(GdImage $im, int $x1, int $y, int $x2, int $color, int $dash = 14, int $gap = 10): void
{
    for ($x = $x1; $x < $x2; $x += $dash + $gap) {
        imageline($im, $x, $y, min($x + $dash, $x2), $y, $color);
    }
}

/* 1) заливка: тёмная фигура + белые линии деталей */
$im = canvas();
$ink   = imagecolorallocate($im, 26, 30, 42);
$white = imagecolorallocate($im, 250, 247, 242);
$soft  = imagecolorallocate($im, 90, 96, 112);

fillShape($im, $HAIR, $ink);
fillShape($im, $NECK, $ink);
fillShape($im, $TORSO, $ink);
fillShape($im, $SLEEVE_L, $ink);
fillShape($im, $SLEEVE_R, $ink);
fillShape($im, $HAND_L, $ink);
fillShape($im, $HAND_R, $ink);
fillShape($im, $SKIRT, $ink);
fillShape($im, $LEG_L, $ink);
fillShape($im, $LEG_R, $ink);

stroke($im, smooth($COLLAR, true), $white, 2);
stroke($im, smooth($COLLAR_TRIM, false), $white, 2);
stroke($im, smooth($WAIST, true), $white, 2);
foreach ($PLEATS as $p) {
    stroke($im, smooth($p, false, 10), $white, 1);
}
foreach ($HAIR_STRANDS as $s) {
    stroke($im, smooth($s, false, 10), $ink, 2);
}
imagepng($im, __DIR__ . '/silhouette.png');

/* 2) только контуры */
$im = canvas();
$dark = imagecolorallocate($im, 24, 26, 34);
$mid  = imagecolorallocate($im, 110, 116, 132);
foreach ([$HAIR, $TORSO, $SLEEVE_L, $SLEEVE_R, $HAND_L, $HAND_R, $SKIRT, $COLLAR] as $shape) {
    stroke($im, smooth($shape, true), $dark, 3);
}
stroke($im, smooth($NECK, true), $mid, 2);
stroke($im, smooth($WAIST, true), $mid, 2);
stroke($im, smooth($COLLAR_TRIM, false), $mid, 2);
foreach ($PLEATS as $p) {
    stroke($im, smooth($p, false, 10), $mid, 1);
}
foreach ($HAIR_STRANDS as $s) {
    stroke($im, smooth($s, false, 10), $dark, 2);
}
imagepng($im, __DIR__ . '/contours.png');

/* 3) эскиз: контур фигуры на фоне композиции (солнце, горизонт, волны) */
$im = canvas();
$sun  = imagecolorallocate($im, 244, 168, 96);
$sun2 = imagecolorallocate($im, 250, 214, 170);
$sea  = imagecolorallocate($im, 176, 182, 196);
$dark = imagecolorallocate($im, 24, 26, 34);

imagefilledellipse($im, 505, 568, 236, 236, $sun2);
for ($r = 300; $r <= 560; $r += 52) {          /* лучи веером */
    for ($a = -105; $a <= -15; $a += 15) {
        $x1 = 505 + (int)($r * cos(deg2rad($a)));
        $y1 = 568 + (int)($r * sin(deg2rad($a)));
        imageline($im, 505, 568, $x1, $y1, $sun2);
    }
}
dashedLine($im, 60, 568, 964, $sun, 26, 14);   /* горизонтальный луч */
imageellipse($im, 505, 568, 236, 236, $sun);
dashedLine($im, 40, 792, 984, $sea, 40, 18);   /* линия горизонта */
for ($y = 830; $y < 1240; $y += 46) {          /* ряды волн */
    dashedLine($im, 40, $y, 984, $sea, 30, 22);
}
stroke($im, smooth($OUTLINE, true), $dark, 3);
imagepng($im, __DIR__ . '/sketch.png');

echo "ok: silhouette.png, contours.png, sketch.png (" . W . "x" . H . ")\n";
