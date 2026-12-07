package app.floatphone.shell

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** One-shot, on-device location lookup. No location is uploaded by this class. */
object PhoneLocationReader {
    fun read(context: Context, timeoutSeconds: Long = 60): JSONObject {
        val fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val coarse = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        if (!fine && !coarse) return JSONObject().put("ok", false).put("error", "location_permission_required")
        val manager = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val providers = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
            .filter { runCatching { manager.isProviderEnabled(it) }.getOrDefault(false) }
        val lastKnown = providers.mapNotNull { provider ->
            runCatching { manager.getLastKnownLocation(provider) }.getOrNull()
        }.maxByOrNull { it.time }

        val result = AtomicReference<Location?>(null)
        val latch = CountDownLatch(1)
        val listeners = mutableListOf<LocationListener>()
        val now = System.currentTimeMillis()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            providers.forEach { provider ->
                runCatching {
                    manager.getCurrentLocation(provider, null, ContextCompat.getMainExecutor(context)) { location ->
                        if (location != null) {
                            val current = result.get()
                            if (current == null || location.accuracy < current.accuracy) result.set(location)
                            latch.countDown()
                        }
                    }
                }
            }
        } else {
            providers.forEach { provider ->
                runCatching {
                    val listener = object : LocationListener {
                        override fun onLocationChanged(location: Location) {
                            val current = result.get()
                            if (current == null || location.accuracy < current.accuracy) result.set(location)
                            latch.countDown()
                        }
                        @Deprecated("Deprecated by Android")
                        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
                        override fun onProviderEnabled(provider: String) {}
                        override fun onProviderDisabled(provider: String) {}
                    }
                    listeners.add(listener)
                    manager.requestLocationUpdates(provider, 0L, 0f, listener, android.os.Looper.getMainLooper())
                }
            }
        }

        if (result.get() == null && providers.isNotEmpty()) runCatching { latch.await(timeoutSeconds, TimeUnit.SECONDS) }
        listeners.forEach { runCatching { manager.removeUpdates(it) } }
        val current = result.get()
        val chosen = current ?: lastKnown
        if (chosen == null) return JSONObject().put("ok", false).put("error", "location_unavailable")
        val age = ((System.currentTimeMillis() - chosen.time).coerceAtLeast(0L)) / 60000.0
        val realtime = current != null
        return JSONObject()
            .put("ok", true)
            .put("latitude", chosen.latitude)
            .put("longitude", chosen.longitude)
            .put("accuracy_m", chosen.accuracy.toDouble())
            .put("altitude_m", if (chosen.hasAltitude()) chosen.altitude else JSONObject.NULL)
            .put("speed_mps", if (chosen.hasSpeed()) chosen.speed.toDouble() else JSONObject.NULL)
            .put("bearing_deg", if (chosen.hasBearing()) chosen.bearing.toDouble() else JSONObject.NULL)
            .put("provider", chosen.provider ?: "unknown")
            .put("timestamp", chosen.time)
            .put("realtime", realtime)
            .put("age_minutes", age)
            .put("fine_permission", fine)
    }
}
