package app.floatphone.shell

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.sqrt

object PhoneSensorReader {
    fun read(context: Context, kind: String): JSONObject {
        val manager = context.getSystemService(Context.SENSOR_SERVICE) as SensorManager
        if (kind == "list") {
            val sensors = JSONArray()
            manager.getSensorList(Sensor.TYPE_ALL).forEach { sensor ->
                sensors.put(JSONObject().put("name", sensor.name).put("type", sensor.type)
                    .put("vendor", sensor.vendor).put("version", sensor.version)
                    .put("resolution", sensor.resolution.toDouble()).put("maxRange", sensor.maximumRange.toDouble()))
            }
            return JSONObject().put("ok", true).put("sensors", sensors)
        }
        val sensorType = when (kind) {
            "light" -> Sensor.TYPE_LIGHT
            "proximity" -> Sensor.TYPE_PROXIMITY
            "motion" -> Sensor.TYPE_ACCELEROMETER
            "direction" -> Sensor.TYPE_ROTATION_VECTOR
            "steps" -> Sensor.TYPE_STEP_COUNTER
            else -> return JSONObject().put("ok", false).put("error", "unsupported_sensor")
        }
        val sensor = manager.getDefaultSensor(sensorType)
            ?: return JSONObject().put("ok", false).put("error", "sensor_unavailable").put("kind", kind)
        val latch = CountDownLatch(1)
        val value = AtomicReference<FloatArray?>(null)
        var sampleCount = 0
        var minMagnitude = Float.MAX_VALUE
        var maxMagnitude = 0f
        val listener = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) {
                val copy = event.values.clone()
                value.set(copy)
                if (kind == "motion" && copy.size >= 3) {
                    val magnitude = sqrt(copy[0] * copy[0] + copy[1] * copy[1] + copy[2] * copy[2])
                    minMagnitude = minOf(minMagnitude, magnitude)
                    maxMagnitude = maxOf(maxMagnitude, magnitude)
                    sampleCount++
                } else {
                    latch.countDown()
                }
            }
            override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}
        }
        val handler = Handler(Looper.getMainLooper())
        val registered = manager.registerListener(listener, sensor, SensorManager.SENSOR_DELAY_NORMAL, handler)
        if (!registered) return JSONObject().put("ok", false).put("error", "sensor_registration_failed")
        if (kind == "motion") handler.postDelayed({ latch.countDown() }, 1000L)
        try {
            latch.await(if (kind == "motion") 1500 else 2500, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } finally {
            manager.unregisterListener(listener)
        }
        val values = value.get() ?: return JSONObject().put("ok", false).put("error", "sensor_timeout").put("kind", kind)
        val result = JSONObject().put("ok", true).put("kind", kind).put("sensor", sensor.name)
        when (kind) {
            "light" -> result.put("lux", values[0].toDouble())
            "proximity" -> result.put("distance_cm", values[0].toDouble()).put("max_range_cm", sensor.maximumRange.toDouble())
            "steps" -> result.put("steps_since_boot", values[0].toDouble())
            "motion" -> result.put("x_mps2", values[0].toDouble()).put("y_mps2", values[1].toDouble())
                .put("z_mps2", values[2].toDouble()).put("magnitude_mps2", sqrt(values[0]*values[0]+values[1]*values[1]+values[2]*values[2]).toDouble())
                .put("sample_count", sampleCount).put("magnitude_range_mps2", JSONArray().put(minMagnitude.toDouble()).put(maxMagnitude.toDouble()))
            "direction" -> {
                val rotation = FloatArray(9)
                val orientation = FloatArray(3)
                SensorManager.getRotationMatrixFromVector(rotation, values)
                SensorManager.getOrientation(rotation, orientation)
                result.put("azimuth_deg", Math.toDegrees(orientation[0].toDouble()))
                    .put("pitch_deg", Math.toDegrees(orientation[1].toDouble()))
                    .put("roll_deg", Math.toDegrees(orientation[2].toDouble()))
            }
        }
        return result
    }
}
