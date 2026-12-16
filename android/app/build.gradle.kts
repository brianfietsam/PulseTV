import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// One place sets the TV app's version: android/version.properties (also read by scripts/android-feed.js).
val versionProps = Properties().apply { rootProject.file("version.properties").inputStream().use { load(it) } }
val appVersionName: String = versionProps.getProperty("versionName")
    ?: error("versionName missing from android/version.properties")
val appVersionCode: Int = appVersionName.split(".").map { it.toInt() }.let { (major, minor, patch) ->
    require(minor < 100 && patch < 100) { "minor and patch must be below 100" }
    major * 10000 + minor * 100 + patch
}

// The website the app opens and updates itself from: the release workflow passes PRIMETV_WEBSITE.
val website: String = ((findProperty("primetvWebsite") as String?) ?: System.getenv("PRIMETV_WEBSITE")
    ?: System.getenv("PULSETV_WEBSITE") ?: System.getenv("LUXXETV_WEBSITE") ?: "https://primetv.party").trimEnd('/')
require(website.startsWith("https://")) { "PRIMETV_WEBSITE must be an https:// address" }
val commit: String = (System.getenv("GITHUB_SHA") ?: "dev").take(7)

// Release signing comes from the environment (GitHub secrets in the release workflow); see docs/ANDROID_TV.md.
val keystorePath: String? = System.getenv("PRIMETV_KEYSTORE")?.takeIf { it.isNotBlank() }

android {
    namespace = "com.pulsetv.tv"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.pulsetv.tv"
        minSdk = 23
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName
        buildConfigField("String", "WEB_URL", "\"$website\"")
        buildConfigField("String", "COMMIT", "\"$commit\"")
    }

    signingConfigs {
        if (keystorePath != null) {
            create("release") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("PRIMETV_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("PRIMETV_KEY_ALIAS")
                keyPassword = System.getenv("PRIMETV_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
            buildConfigField("boolean", "SELF_UPDATE", "true")
            manifestPlaceholders["appLabel"] = "PrimeTV"
        }
        debug {
            // Installs next to the released app; never updates itself (it is signed with a different key).
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
            buildConfigField("boolean", "SELF_UPDATE", "false")
            manifestPlaceholders["appLabel"] = "PrimeTV (dev)"
        }
    }

    buildFeatures { buildConfig = true }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    lint {
        abortOnError = true
        checkReleaseBuilds = true
    }

    testOptions { unitTests.isReturnDefaultValues = true }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
