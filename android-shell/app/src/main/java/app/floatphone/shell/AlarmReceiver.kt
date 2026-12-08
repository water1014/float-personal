package app.floatphone.shell

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build

class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra("alarm_id").orEmpty()
        val isSnooze = intent.getBooleanExtra("is_snooze", false)
        val data = if (isSnooze) {
            org.json.JSONObject().put("id", id).put("label", intent.getStringExtra("alarm_label") ?: "稍后提醒")
        } else PhoneAlarmScheduler.onTriggered(context, id)
        if (data == null) return
        val service = Intent(context, AlarmRingingService::class.java)
            .putExtra("alarm_id", data.optString("id"))
            .putExtra("alarm_label", data.optString("label", "Float 闹钟"))
        runCatching {
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(service) else context.startService(service)
        }
    }
}
