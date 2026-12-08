package app.floatphone.shell

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import java.util.UUID

class AlarmActionReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION_STOP = "app.floatphone.shell.ALARM_STOP"
        const val ACTION_SNOOZE = "app.floatphone.shell.ALARM_SNOOZE"
    }

    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ACTION_STOP -> context.stopService(Intent(context, AlarmRingingService::class.java))
            ACTION_SNOOZE -> {
                if (!PhoneAlarmScheduler.canScheduleExact(context)) {
                    PhoneAlarmScheduler.requestExactPermission(context)
                    context.stopService(Intent(context, AlarmRingingService::class.java))
                    return
                }
                val id = "snooze-" + UUID.randomUUID().toString()
                val label = intent.getStringExtra("alarm_label") ?: "稍后提醒"
                val pending = PendingIntent.getBroadcast(
                    context, id.hashCode(),
                    Intent(context, AlarmReceiver::class.java).apply {
                        action = "app.floatphone.shell.ALARM_TRIGGER"
                        putExtra("alarm_id", id)
                        putExtra("alarm_label", label)
                        putExtra("is_snooze", true)
                    },
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                val manager = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
                manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + 5 * 60 * 1000L, pending)
                context.stopService(Intent(context, AlarmRingingService::class.java))
            }
        }
    }
}
