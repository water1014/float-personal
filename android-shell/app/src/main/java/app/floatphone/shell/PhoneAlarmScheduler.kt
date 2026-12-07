package app.floatphone.shell

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.UUID

/** Persistent local alarm scheduler. No server or cloud dependency. */
object PhoneAlarmScheduler {
    private const val PREFS = "float_phone_alarms"
    private const val KEY = "items"

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun read(context: Context): JSONArray = runCatching {
        JSONArray(prefs(context).getString(KEY, "[]") ?: "[]")
    }.getOrElse { JSONArray() }

    private fun save(context: Context, items: JSONArray) {
        prefs(context).edit().putString(KEY, items.toString()).apply()
    }

    fun canScheduleExact(context: Context): Boolean {
        val manager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.S || manager.canScheduleExactAlarms()
    }

    fun requestExactPermission(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            runCatching {
                context.startActivity(Intent(android.provider.Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM)
                    .setData(android.net.Uri.parse("package:" + context.packageName))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
        }
    }

    private fun nextTime(hour: Int, minute: Int, days: JSONArray, after: Long = System.currentTimeMillis()): Long {
        val validDays = (0 until days.length()).mapNotNull { days.optInt(it, -1).takeIf { d -> d in 1..7 } }.toSet()
        val base = Calendar.getInstance().apply {
            timeInMillis = after
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
            set(Calendar.HOUR_OF_DAY, hour.coerceIn(0, 23))
            set(Calendar.MINUTE, minute.coerceIn(0, 59))
        }
        if (validDays.isEmpty()) {
            if (base.timeInMillis <= after) base.add(Calendar.DAY_OF_YEAR, 1)
            return base.timeInMillis
        }
        for (offset in 0..7) {
            val candidate = (base.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, offset) }
            val weekday = candidate.get(Calendar.DAY_OF_WEEK)
            val normalized = if (weekday == Calendar.SUNDAY) 7 else weekday - 1
            if (normalized in validDays && candidate.timeInMillis > after) return candidate.timeInMillis
        }
        return base.apply { add(Calendar.DAY_OF_YEAR, 7) }.timeInMillis
    }

    private fun pendingIntent(context: Context, id: String): PendingIntent {
        val requestCode = id.hashCode()
        val intent = Intent(context, AlarmReceiver::class.java).apply {
            action = "app.floatphone.shell.ALARM_TRIGGER"
            putExtra("alarm_id", id)
        }
        return PendingIntent.getBroadcast(context, requestCode, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun schedule(context: Context, item: JSONObject): Boolean {
        val manager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
        val id = item.optString("id")
        if (id.isBlank() || !item.optBoolean("enabled", true)) {
            if (id.isNotBlank()) manager.cancel(pendingIntent(context, id))
            return true
        }
        if (!canScheduleExact(context)) return false
        val days = item.optJSONArray("repeatDays") ?: JSONArray()
        return runCatching {
            val at = nextTime(item.optInt("hour"), item.optInt("minute"), days)
            item.put("nextAt", at)
            manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pendingIntent(context, id))
            true
        }.getOrDefault(false)
    }

    fun list(context: Context): JSONObject {
        val items = read(context)
        val out = JSONArray()
        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: continue
            out.put(JSONObject(item.toString()))
        }
        return JSONObject().put("ok", true).put("alarms", out)
            .put("exactAlarmPermission", canScheduleExact(context))
    }

    fun add(context: Context, label: String, hour: Int, minute: Int, repeatDays: JSONArray): JSONObject {
        if (label.isBlank() || hour !in 0..23 || minute !in 0..59) return JSONObject().put("ok", false).put("error", "invalid_alarm")
        if (!canScheduleExact(context)) {
            requestExactPermission(context)
            return JSONObject().put("ok", false).put("error", "exact_alarm_permission_required")
                .put("message", "请在系统设置中允许 Float 设置精确闹钟，然后重新添加。")
        }
        val items = read(context)
        val item = JSONObject().put("id", UUID.randomUUID().toString())
            .put("label", label.take(100)).put("hour", hour).put("minute", minute)
            .put("repeatDays", repeatDays).put("enabled", true)
        if (!schedule(context, item)) return JSONObject().put("ok", false).put("error", "exact_alarm_permission_required")
        items.put(item); save(context, items)
        return JSONObject().put("ok", true).put("alarm", item)
    }

    fun change(context: Context, id: String, label: String, hour: Int, minute: Int, repeatDays: JSONArray, enabled: Boolean): JSONObject {
        if (id.isBlank() || label.isBlank() || hour !in 0..23 || minute !in 0..59) return JSONObject().put("ok", false).put("error", "invalid_alarm")
        if (enabled && !canScheduleExact(context)) {
            requestExactPermission(context)
            return JSONObject().put("ok", false).put("error", "exact_alarm_permission_required")
        }
        val items = read(context)
        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: continue
            if (item.optString("id") != id) continue
            item.put("label", label.take(100)).put("hour", hour).put("minute", minute)
                .put("repeatDays", repeatDays).put("enabled", enabled)
            if (!schedule(context, item)) return JSONObject().put("ok", false).put("error", "exact_alarm_permission_required")
            save(context, items)
            return JSONObject().put("ok", true).put("alarm", item)
        }
        return JSONObject().put("ok", false).put("error", "alarm_not_found")
    }

    fun delete(context: Context, id: String): JSONObject {
        val items = read(context)
        val kept = JSONArray()
        var removed = false
        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: continue
            if (item.optString("id") == id) {
                (context.getSystemService(Context.ALARM_SERVICE) as AlarmManager).cancel(pendingIntent(context, id))
                removed = true
            } else kept.put(item)
        }
        save(context, kept)
        return JSONObject().put("ok", removed).put("id", id).put("error", if (removed) JSONObject.NULL else "alarm_not_found")
    }

    fun onTriggered(context: Context, id: String): JSONObject? {
        val items = read(context)
        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: continue
            if (item.optString("id") != id || !item.optBoolean("enabled", true)) continue
            val label = item.optString("label", "Float 闹钟")
            val days = item.optJSONArray("repeatDays") ?: JSONArray()
            if (days.length() == 0) {
                item.put("enabled", false)
                save(context, items)
            } else {
                schedule(context, item)
                save(context, items)
            }
            return JSONObject().put("id", id).put("label", label)
        }
        return null
    }

    fun rescheduleIfPermissionChanged(context: Context) {
        val current = canScheduleExact(context)
        val wasAllowed = prefs(context).getBoolean("exact_permission_last", false)
        if (current && !wasAllowed) rescheduleAll(context)
        prefs(context).edit().putBoolean("exact_permission_last", current).apply()
    }

    fun rescheduleAll(context: Context) {
        if (!canScheduleExact(context)) return
        val items = read(context)
        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: continue
            if (item.optBoolean("enabled", true)) runCatching { schedule(context, item) }
        }
        save(context, items)
        prefs(context).edit().putBoolean("exact_permission_last", canScheduleExact(context)).apply()
    }
}
