#include <jni.h>

// The full mobile library exports node::Start(int, char**). No JS/native
// interface is installed in the WebView. Both paths are internal Android paths.
extern int node_start(int, char **) __asm__("_ZN4node5StartEiPPc");

JNIEXPORT jint JNICALL Java_org_dreamspan_alpha_Main_startNode(
    JNIEnv *env, jclass type, jstring entry, jstring result) {
    // libuv expects writable, contiguous argv storage for the process title.
    const char prefix[] = "node\0--optimize-for-size";
    char storage[8192];
    for (unsigned int i = 0; i < sizeof(prefix); i++) storage[i] = prefix[i];
    char *args[] = {storage, storage + sizeof("node"), storage + sizeof(prefix), 0, 0};
    jsize n = (*env)->GetStringUTFLength(env, entry);
    jsize m = (*env)->GetStringUTFLength(env, result);
    if (sizeof(prefix) + n + m + 2 > sizeof(storage)) return -1;
    args[3] = args[2] + n + 1;
    args[2][n] = args[3][m] = 0;
    (*env)->GetStringUTFRegion(env, entry, 0, (*env)->GetStringLength(env, entry), args[2]);
    (*env)->GetStringUTFRegion(env, result, 0, (*env)->GetStringLength(env, result), args[3]);
    return node_start(4, args);
}
