package net.webpolka.americanball8;

import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import java.util.ArrayList;
import java.util.List;

/**
 * MainActivity — Android-оболочка American 8-Ball (прототип Capacitor).
 *
 * Настройки под мобильную игру:
 *  - KEEP_SCREEN_ON: экран не гаснет во время партии (замена веб-Wake Lock);
 *  - layoutInDisplayCutoutMode=SHORT_EDGES: рисуем под вырезом экрана;
 *  - immersive sticky: системные панели (статус-бар, навигация) скрыты,
 *    показываются временно при свайпе от края и сами скрываются обратно;
 *  - setSystemGestureExclusionRects (Android 10+): пытаемся вытеснить
 *    системные жесты из вертикальных полос у левого и правого края экрана —
 *    там у Realme UI жесты яркости (слева) и громкости (справа), конфликтующие
 *    с игровыми джойстиками. ОС ограничивает зону вытеснения ~200 dp на край,
 *    и ColorOS/Realme UI может игнорировать вытеснение для своих OEM-жестов —
 *    работоспособность проверяется на реальном устройстве.
 *
 * Ориентация landscape зафиксирована в AndroidManifest.xml
 * (android:screenOrientation="sensorLandscape").
 */
public class MainActivity extends BridgeActivity {

    /** Ширина зоны вытеснения от края экрана (dp). Джойстики стоят в 44px от
     *  края с ручкой до ~164px; на типичных плотностях 48dp это перекрывает. */
    private static final int EXCLUSION_WIDTH_DP = 48;

    /** Высота зоны вытеснения (dp). Лимит системы — 200 dp на край. */
    private static final int EXCLUSION_HEIGHT_DP = 200;

    /** Вертикальный центр джойстиков в CSS (top: 56% + translateY(-50%)). */
    private static final float JOYSTICK_CENTER_FRACTION = 0.56f;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Экран не гаснет во время игры.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        // Рисуем под вырезом экрана (чёлка/отверстие камеры) — полный fullscreen.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode =
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }
        // Зоны вытеснения нужно переприменять после каждой раскладки —
        // система сбрасывает их при изменении размеров view.
        View root = findViewById(android.R.id.content);
        if (root != null) {
            root.addOnLayoutChangeListener(
                (v, l, t, r, b, ol, ot, or, ob) -> applyGestureExclusions());
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            hideSystemBars();
            applyGestureExclusions();
        }
    }

    /** Immersive sticky: панели скрыты, свайп от края показывает их временно. */
    private void hideSystemBars() {
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setSystemBarsBehavior(
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.hide(WindowInsetsCompat.Type.systemBars());
    }

    /**
     * Вытеснение системных жестов из краёв: две вертикальные полосы
     * (левая и правая), центрированные по вертикальному положению джойстиков.
     * Применимо только с Android 10 (API 29).
     */
    private void applyGestureExclusions() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return;
        View root = findViewById(android.R.id.content);
        if (root == null) return;

        float density = getResources().getDisplayMetrics().density;
        int width = (int) TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP, EXCLUSION_WIDTH_DP, getResources().getDisplayMetrics());
        int height = (int) TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP, EXCLUSION_HEIGHT_DP, getResources().getDisplayMetrics());

        int w = root.getWidth();
        int h = root.getHeight();
        if (w <= 0 || h <= 0) return;

        int bandTop = (int) (h * JOYSTICK_CENTER_FRACTION - height / 2f);
        bandTop = Math.max(0, Math.min(bandTop, h - height));
        int bandBottom = Math.min(h, bandTop + height);

        List<Rect> rects = new ArrayList<>();
        rects.add(new Rect(0, bandTop, width, bandBottom));                    // левый край
        rects.add(new Rect(Math.max(0, w - width), bandTop, w, bandBottom));   // правый край
        root.setSystemGestureExclusionRects(rects);
    }
}
