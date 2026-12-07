package com.pulsetv.tv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class UpdateFeedTest {
    private val sha = "a".repeat(64)
    private fun feed(
        file: String = "PulseTV-AndroidTV-1.0.1.apk", code: Int = 10001, name: String = "1.0.1",
        sha256: String = sha, bytes: Long = 1234,
    ) = """{"versionName":"$name","versionCode":$code,"file":"$file","sha256":"$sha256","bytes":$bytes,"commit":"abc1234"}"""

    @Test fun parsesWhatAndroidFeedJsWrites() {
        val e = UpdateFeed.parse(feed())
        assertEquals(UpdateFeed.Entry("1.0.1", 10001, "PulseTV-AndroidTV-1.0.1.apk", sha, 1234), e)
    }

    @Test fun onlyAHigherVersionCodeIsAnUpdate() {
        val e = UpdateFeed.parse(feed(code = 10001))
        assertTrue(UpdateFeed.isNewer(e, 10000))
        assertFalse(UpdateFeed.isNewer(e, 10001))
        assertFalse(UpdateFeed.isNewer(e, 10100))
    }

    @Test fun refusesFileNamesThatLeaveTheDownloadFolder() {
        for (bad in listOf("../evil.apk", "a/b.apk", "x.exe", "", "..apk")) {
            assertThrows(UpdateFeed.BadFeed::class.java) { UpdateFeed.parse(feed(file = bad)) }
        }
    }

    @Test fun refusesMissingOrMalformedFields() {
        assertThrows(UpdateFeed.BadFeed::class.java) { UpdateFeed.parse("not json") }
        assertThrows(UpdateFeed.BadFeed::class.java) { UpdateFeed.parse(feed(sha256 = "xyz")) }
        assertThrows(UpdateFeed.BadFeed::class.java) { UpdateFeed.parse(feed(code = 0)) }
        assertThrows(UpdateFeed.BadFeed::class.java) { UpdateFeed.parse(feed(name = "")) }
        assertThrows(UpdateFeed.BadFeed::class.java) { UpdateFeed.parse(feed(bytes = 0)) }
        assertThrows(UpdateFeed.BadFeed::class.java) { UpdateFeed.parse(feed(bytes = UpdateFeed.MAX_APK_BYTES + 1)) }
    }

    @Test fun urlsAreUnderTheWebsite() {
        val e = UpdateFeed.parse(feed())
        assertEquals("https://x.web.app/downloads/android/latest.json", UpdateFeed.feedUrl("https://x.web.app/"))
        assertEquals("https://x.web.app/downloads/android/PulseTV-AndroidTV-1.0.1.apk", UpdateFeed.apkUrl("https://x.web.app", e))
    }

    @Test fun aDownloadMustMatchSizeAndHash() {
        val f = File.createTempFile("ltv", ".apk")
        try {
            f.writeText("hello")
            // sha256("hello")
            val good = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
            assertEquals(good, UpdateFeed.sha256(f))
            assertTrue(UpdateFeed.matches(f, UpdateFeed.Entry("1", 1, "a.apk", good, 5)))
            assertFalse(UpdateFeed.matches(f, UpdateFeed.Entry("1", 1, "a.apk", good, 6)))
            assertFalse(UpdateFeed.matches(f, UpdateFeed.Entry("1", 1, "a.apk", sha, 5)))
        } finally { f.delete() }
    }
}
