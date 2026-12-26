# Keep the embedded Node JNI bridge class and its native method names intact so
# libopenagi_node.so resolves Java_sh_openagi_mobile_embedded_EmbeddedAgent_startNode.
-keep class sh.openagi.mobile.embedded.EmbeddedAgent {
    native <methods>;
}

-keepclasseswithmembernames,includedescriptorclasses class * {
    native <methods>;
}
