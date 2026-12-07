package app.floatphone.shell

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ComponentName
import android.graphics.Path
import android.graphics.Bitmap
import android.os.Build
import android.util.Base64
import android.view.Display
import java.io.ByteArrayOutputStream
import android.graphics.Rect
import android.os.Build
import android.provider.Settings
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject

/**
 * 只有用户在 Android 系统设置中手动启用后才工作。
 * 提供屏幕语义读取、点击/滑动、焦点文本输入和少量系统级动作。
 */
class FloatAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile var instance: FloatAccessibilityService? = null
            private set

        fun isEnabled(context: android.content.Context): Boolean {
            val expected = ComponentName(context, FloatAccessibilityService::class.java).flattenToString()
            val enabled = Settings.Secure.getString(
                context.contentResolver,
                Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
            ) ?: return false
            return enabled.split(':').any { it.equals(expected, ignoreCase = true) }
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit

    override fun onInterrupt() = Unit

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    fun snapshot(): String {
        val root = rootInActiveWindow ?: return JSONObject()
            .put("available", false)
            .put("reason", "no_active_window")
            .toString()
        val result = JSONObject()
            .put("available", true)
            .put("packageName", root.packageName?.toString() ?: "")
            .put("window", root.className?.toString() ?: "")
            .put("nodes", JSONArray())
        appendNodes(root, result.getJSONArray("nodes"), 0, intArrayOf(0))
        return result.toString()
    }

    private fun appendNodes(
        node: AccessibilityNodeInfo,
        output: JSONArray,
        depth: Int,
        count: IntArray
    ) {
        if (depth > 18 || count[0] >= 300) return
        count[0]++
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        val item = JSONObject()
            .put("className", node.className?.toString() ?: "")
            .put("text", if (node.isPassword) "" else node.text?.toString()?.take(500) ?: "")
            .put("description", if (node.isPassword) "" else node.contentDescription?.toString()?.take(500) ?: "")
            .put("viewId", node.viewIdResourceName ?: "")
            .put("packageName", node.packageName?.toString() ?: "")
            .put("clickable", node.isClickable)
            .put("editable", node.isEditable)
            .put("scrollable", node.isScrollable)
            .put("bounds", JSONArray().put(bounds.left).put(bounds.top).put(bounds.right).put(bounds.bottom))
            .put("depth", depth)
        output.put(item)
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            appendNodes(child, output, depth + 1, count)
            child.recycle()
            if (count[0] >= 300) break
        }
    }

    /**
     * Capture one user-requested screen frame. This is never run in the background.
     * The caller must obtain explicit confirmation before invoking this method.
     */
    fun captureScreenOnce(onResult: (String?) -> Unit) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            onResult(null)
            return
        }
        takeScreenshot(
            Display.DEFAULT_DISPLAY,
            mainExecutor,
            object : AccessibilityService.TakeScreenshotCallback() {
                override fun onSuccess(screenshot: AccessibilityService.ScreenshotResult) {
                    try {
                        val hardwareBitmap = Bitmap.wrapHardwareBuffer(
                            screenshot.hardwareBuffer,
                            screenshot.colorSpace
                        ) ?: run {
                            onResult(null)
                            return
                        }
                        val bitmap = hardwareBitmap.copy(Bitmap.Config.ARGB_8888, false)
                        hardwareBitmap.recycle()
                        val output = ByteArrayOutputStream()
                        val ok = bitmap.compress(Bitmap.CompressFormat.JPEG, 72, output)
                        bitmap.recycle()
                        if (!ok) {
                            onResult(null)
                            return
                        }
                        onResult(Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP))
                    } catch (_: Exception) {
                        onResult(null)
                    } finally {
                        runCatching { screenshot.hardwareBuffer.close() }
                    }
                }

                override fun onFailure(errorCode: Int) {
                    onResult(null)
                }
            }
        )
    }

    fun tap(x: Int, y: Int): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return false
        val path = Path().apply { moveTo(x.toFloat(), y.toFloat()) }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, 90))
            .build()
        return dispatchGesture(gesture, null, null)
    }

    fun swipe(x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Long): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return false
        val safeDuration = durationMs.coerceIn(80L, 1500L)
        val path = Path().apply {
            moveTo(x1.toFloat(), y1.toFloat())
            lineTo(x2.toFloat(), y2.toFloat())
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, safeDuration))
            .build()
        return dispatchGesture(gesture, null, null)
    }

    fun typeText(value: String): Boolean {
        val root = rootInActiveWindow ?: return false
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: root
        return try {
            if (!focused.isEditable || focused.isPassword) return false
            val args = android.os.Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
            }
            focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        } finally {
            if (focused !== root) focused.recycle()
            root.recycle()
        }
    }

    fun globalAction(action: String): Boolean {
        val id = when (action.lowercase()) {
            "back" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents" -> GLOBAL_ACTION_RECENTS
            "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
            "quick_settings" -> GLOBAL_ACTION_QUICK_SETTINGS
            "lock_screen" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) GLOBAL_ACTION_LOCK_SCREEN else return false
            else -> return false
        }
        return performGlobalAction(id)
    }
}
