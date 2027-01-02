import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from "expo-audio";
import * as DocumentPicker from "expo-document-picker";
import { File, Paths } from "expo-file-system";
import * as ImageManipulator from "expo-image-manipulator";
import { fetch as expoFetch } from "expo/fetch";
import { useEffect, useRef, useState } from "react";
import {
  Animated,
  Easing,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from "react-native";
import { fetchGojiMemory, getGojiUserId, saveGojiMemory } from "../gojiMemory";

const mikuGojiImage = require("../../assets/images/miku_goji.png");
const mikuImage = require("../../assets/images/miku.png");
const gojiraImage = require("../../assets/images/gojira.png");

const API_BASE_URL = "https://gojiai-1.onrender.com";

type ChatMessage = {
  id: string;
  text: string;
  sender: "user" | "ai";
  imageUri?: string | null;
};

function ThinkingDots() {
  const animations = useRef([
    new Animated.Value(0.3),
    new Animated.Value(0.3),
    new Animated.Value(0.3),
  ]).current;

  useEffect(() => {
    const loops = animations.map((value, index) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(index * 180),
          Animated.timing(value, {
            toValue: 1,
            duration: 350,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
          Animated.timing(value, {
            toValue: 0.3,
            duration: 350,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
        ])
      )
    );

    loops.forEach((loop) => loop.start());

    return () => loops.forEach((loop) => loop.stop());
  }, [animations]);

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
      {animations.map((animation, index) => (
        <Animated.View
          key={index}
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: "#63E8E1",
            opacity: animation,
            transform: [
              {
                translateY: animation.interpolate({
                  inputRange: [0.3, 1],
                  outputRange: [3, -3],
                }),
              },
            ],
          }}
        />
      ))}
    </View>
  );
}

export default function HomeScreen() {
  const { width } = useWindowDimensions();
  const isDesktop = width >= 768;

  const [message, setMessage] = useState("");
  const [isThinking, setIsThinking] = useState(false);
  const [autoRead, setAutoRead] = useState(false);
  const [playingMessageId, setPlayingMessageId] = useState<string | null>(null);
  const [loadingAudioId, setLoadingAudioId] = useState<string | null>(null);

  const [memoryVisible, setMemoryVisible] = useState(false);
  const [memoryNotes, setMemoryNotes] = useState("");
  const [memoryStatus, setMemoryStatus] = useState("");

  const [uploadedFile, setUploadedFile] = useState<string | null>(null);
  const [uploadedPdfText, setUploadedPdfText] = useState("");
  const [uploadedImageBase64, setUploadedImageBase64] = useState<string | null>(null);
  const [uploadedImageMimeType, setUploadedImageMimeType] = useState<string | null>(null);
  const [uploadedImage, setUploadedImage] = useState<string | null>(null);

  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "1",
      text: "Hey! I'm Goji AI 🤖💙\nWhat can I help you with?",
      sender: "ai",
    },
  ]);

  const audioCacheRef = useRef<Record<string, string>>({});
  const activePlayerRef = useRef<AudioPlayer | null>(null);

  const stopActiveAudio = () => {
    if (activePlayerRef.current) {
      try {
        activePlayerRef.current.pause();
        activePlayerRef.current.remove();
      } catch {
        // ignore cleanup errors
      }
      activePlayerRef.current = null;
    }
    setPlayingMessageId(null);
  };

  useEffect(() => {
    setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: false,
    }).catch(() => {});

    return () => {
      stopActiveAudio();
    };
  }, []);

  const openMemory = async () => {
    setMemoryVisible(true);
    setMemoryStatus("Loading...");
    try {
      const notes = await fetchGojiMemory();
      setMemoryNotes(notes);
      setMemoryStatus("Synced");
    } catch {
      setMemoryStatus("Failed to load");
    }
  };

  const handleSaveMemory = async () => {
    setMemoryStatus("Saving...");
    try {
      await saveGojiMemory(memoryNotes);
      setMemoryStatus("Saved");
    } catch {
      setMemoryStatus("Failed to save");
    }
  };

  const toggleSpeakMessage = async (msg: ChatMessage) => {
    if (playingMessageId === msg.id) {
      stopActiveAudio();
      return;
    }

    stopActiveAudio();
    setLoadingAudioId(msg.id);

    try {
      let localUri = audioCacheRef.current[msg.id];

      if (!localUri) {
        const response = await expoFetch(`${API_BASE_URL}/speak`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: msg.text, voice: "nova" }),
        });

        if (!response.ok) {
          throw new Error(`TTS HTTP ${response.status}`);
        }

        const bytes = new Uint8Array(await response.arrayBuffer());
        const outFile = new File(Paths.cache, `goji_tts_${msg.id}.mp3`);
        outFile.write(bytes);
        localUri = outFile.uri;
        audioCacheRef.current[msg.id] = localUri;
      }

      const player = createAudioPlayer({ uri: localUri });
      activePlayerRef.current = player;
      setPlayingMessageId(msg.id);

      player.addListener("playbackStatusUpdate", (status) => {
        if (status.didJustFinish) {
          stopActiveAudio();
        }
      });

      player.play();
    } catch (error) {
      console.error("Speak error:", error);
      stopActiveAudio();
    } finally {
      setLoadingAudioId(null);
    }
  };

  const clearAttachments = () => {
    setUploadedFile(null);
    setUploadedPdfText("");
    setUploadedImageBase64(null);
    setUploadedImageMimeType(null);
    setUploadedImage(null);
  };

  const fetchChatWithRetry = async (payload: {
    userId: string;
    message: string;
    pdfText: string;
    imageBase64: string | null;
    imageMimeType: string | null;
  }) => {
    const delays = [0, 1500];
    let lastError: unknown;

    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt] > 0) {
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 90000);

      try {
        const response = await expoFetch(`${API_BASE_URL}/chat`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        const responseText = await response.text();
        let data: { reply?: string; error?: string };

        try {
          data = JSON.parse(responseText);
        } catch {
          throw new Error(
            `Goji returned non-JSON data (HTTP ${response.status}): ${responseText.slice(0, 200)}`
          );
        }

        if (data.error === "DAILY_QUOTA_EXHAUSTED") {
          return {
            reply:
              data.reply ||
              "Hey! 🐉💙 Your daily limit has been reached. Come back tomorrow!",
          };
        }

        if (!response.ok) {
          throw new Error(data.error || `HTTP ${response.status}`);
        }

        return {
          reply: data.reply || "No response from Goji.",
        };
      } catch (error) {
        clearTimeout(timeoutId);
        lastError = error;
      }
    }

    throw lastError;
  };

  const sendMessage = async () => {
    if (!message.trim() || isThinking) return;

    const userMessage = message.trim();
    const sentImageUri = uploadedImage;
    const userId = await getGojiUserId();
    const payload = {
      userId,
      message: userMessage,
      pdfText: uploadedPdfText,
      imageBase64: uploadedImageBase64,
      imageMimeType: uploadedImageMimeType,
    };

    setMessages((old) => [
      ...old,
      {
        id: Date.now().toString(),
        text: userMessage,
        sender: "user",
        imageUri: sentImageUri,
      },
    ]);

    setMessage("");
    clearAttachments();
    setIsThinking(true);

    try {
      const result = await fetchChatWithRetry(payload);
      const aiMsg: ChatMessage = {
        id: (Date.now() + 1).toString(),
        text: result.reply,
        sender: "ai",
      };

      setMessages((old) => [...old, aiMsg]);

      if (autoRead) {
        toggleSpeakMessage(aiMsg);
      }
    } catch (error: unknown) {
      const errMessage =
        error instanceof Error ? error.message : "Connection dropped.";
      const friendlyError =
        errMessage.includes("AbortError") || errMessage.includes("aborted")
          ? "Goji took too long on this connection. Try again."
          : `Goji error: ${errMessage}`;

      setMessages((old) => [
        ...old,
        {
          id: (Date.now() + 1).toString(),
          text: friendlyError,
          sender: "ai",
        },
      ]);
    } finally {
      setIsThinking(false);
    }
  };

  const pickAndUploadFile = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ["application/pdf", "image/*"],
        copyToCacheDirectory: true,
      });

      if (result.canceled || !result.assets?.length) return;

      const selectedFile = result.assets[0];
      clearAttachments();

      const isImage =
        selectedFile.mimeType?.startsWith("image/") ||
        /\.(jpg|jpeg|png|webp|gif)$/i.test(selectedFile.name || "");

      if (isImage) {
        const manipulated = await ImageManipulator.manipulateAsync(
          selectedFile.uri,
          [{ resize: { width: 1024 } }],
          {
            compress: 0.5,
            format: ImageManipulator.SaveFormat.JPEG,
            base64: true,
          }
        );

        if (!manipulated.base64) {
          setMessages((old) => [
            ...old,
            {
              id: Date.now().toString(),
              text: "Couldn't read image data. Try another photo.",
              sender: "ai",
            },
          ]);
          clearAttachments();
          return;
        }

        setUploadedFile(selectedFile.name || "Image attached");
        setUploadedImageBase64(manipulated.base64);
        setUploadedImageMimeType("image/jpeg");
        setUploadedImage(manipulated.uri);
        return;
      }

      if (
        selectedFile.mimeType === "application/pdf" ||
        /\.pdf$/i.test(selectedFile.name || "")
      ) {
        setUploadedFile(selectedFile.name);
        const file = new File(selectedFile.uri);
        const formData = new FormData();
        formData.append("file", file as unknown as Blob);

        const response = await expoFetch(`${API_BASE_URL}/upload`, {
          method: "POST",
          body: formData,
        });

        const data = await response.json();
        if (response.ok) {
          setUploadedPdfText(data.text || "");
        } else {
          clearAttachments();
          setMessages((old) => [
            ...old,
            {
              id: Date.now().toString(),
              text: data.error || "Failed to process PDF.",
              sender: "ai",
            },
          ]);
        }
      }
    } catch (error) {
      console.error("Upload error:", error);
      clearAttachments();
      setMessages((old) => [
        ...old,
        {
          id: Date.now().toString(),
          text: "Could not attach that file. Try again.",
          sender: "ai",
        },
      ]);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={[styles.contentFrame, isDesktop && styles.desktopContentFrame]}>
        {/* HEADER */}
        <View style={[styles.header, isDesktop && styles.desktopHeader]}>
          <Image source={gojiraImage} style={styles.gojiraHeader} />

          <View style={styles.headerCenter}>
            <Text style={styles.title}>Goji AI</Text>
            <Text style={styles.subtitle}>Miku × Gojira AI Companion</Text>
            <View style={styles.headerControls}>
              <TouchableOpacity
                style={[styles.autoReadPill, autoRead && styles.autoReadPillActive]}
                onPress={() => setAutoRead((prev) => !prev)}
              >
                <Text style={styles.autoReadText}>
                  Auto-read: {autoRead ? "ON" : "OFF"}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.memoryPill} onPress={openMemory}>
                <Text style={styles.memoryPillText}>Memory</Text>
              </TouchableOpacity>
            </View>
          </View>

          <Image source={mikuImage} style={styles.mikuHeader} />
        </View>

        {/* MAIN CHAT */}
        <FlatList
          data={messages}
          keyExtractor={(item) => item.id}
          contentContainerStyle={[styles.chat, isDesktop && styles.desktopChat]}
          ListHeaderComponent={
            <View style={[styles.heroCard, isDesktop && styles.desktopHeroCard]}>
              <Image
                source={mikuGojiImage}
                style={[styles.heroImage, isDesktop && styles.desktopHeroImage]}
              />
              <Text style={styles.heroTitle}>Welcome to Goji AI 💙</Text>
              <Text style={styles.heroSubtitle}>
                Your Miku × Gojira AI companion
              </Text>
            </View>
          }
          renderItem={({ item }) => (
            <View
              style={[
                styles.messageRow,
                item.sender === "user" ? styles.userRow : styles.aiRow,
                isDesktop && styles.desktopMessageRow,
                item.sender === "user" &&
                  isDesktop &&
                  styles.desktopUserMessageRow,
              ]}
            >
              {item.sender === "ai" && (
                <Image source={gojiraImage} style={styles.avatar} />
              )}

              <View
                style={[
                  styles.message,
                  item.sender === "user" ? styles.userMessage : styles.aiMessage,
                  isDesktop && styles.desktopMessage,
                ]}
              >
                {item.sender === "user" && item.imageUri ? (
                  <Image
                    source={{ uri: item.imageUri }}
                    style={styles.messageImage}
                  />
                ) : null}
                <Text style={styles.messageText}>{item.text}</Text>
                {item.sender === "ai" && (
                  <TouchableOpacity
                    style={styles.speakButton}
                    onPress={() => toggleSpeakMessage(item)}
                  >
                    <Text style={styles.speakButtonText}>
                      {loadingAudioId === item.id
                        ? "⏳ Loading..."
                        : playingMessageId === item.id
                        ? "⏸ Pause"
                        : "🔊 Play"}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>

              {item.sender === "user" && (
                <Image source={mikuImage} style={styles.avatar} />
              )}
            </View>
          )}
          ListFooterComponent={
            isThinking ? (
              <View style={[styles.messageRow, styles.aiRow]}>
                <Image source={gojiraImage} style={styles.avatar} />
                <View style={[styles.message, styles.aiMessage]}>
                  <ThinkingDots />
                </View>
              </View>
            ) : null
          }
        />

        {/* ATTACHMENT PREVIEW BAR */}
        {(uploadedImage || uploadedFile) && (
          <View
            style={[
              styles.uploadedFileBar,
              isDesktop && styles.desktopInputArea,
            ]}
          >
            {uploadedImage ? (
              <Image
                source={{ uri: uploadedImage }}
                style={styles.previewThumbnail}
              />
            ) : (
              <Text style={styles.uploadedFileIcon}>📄</Text>
            )}
            <View style={{ flex: 1 }}>
              <Text style={styles.uploadedFileName} numberOfLines={1}>
                {uploadedFile || "Attachment ready"}
              </Text>
              <Text style={styles.uploadedFileStatus}>
                {uploadedImage ? "Image ready to send ✓" : "PDF ready ✓"}
              </Text>
            </View>
            <TouchableOpacity onPress={clearAttachments}>
              <Text style={styles.clearAttachmentText}>✕</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* INPUT */}
        <View style={[styles.inputArea, isDesktop && styles.desktopInputArea]}>
          <TouchableOpacity
            style={styles.attachButton}
            onPress={pickAndUploadFile}
          >
            <Text style={styles.attachText}>📎</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.voiceButton}
            onPress={() => {
              const lastAi = [...messages].reverse().find((m) => m.sender === "ai");
              if (lastAi) toggleSpeakMessage(lastAi);
            }}
          >
            <Text style={styles.voiceText}>
              {playingMessageId ? "⏹" : "🎤"}
            </Text>
          </TouchableOpacity>

          <TextInput
            style={styles.input}
            placeholder="Message Goji AI..."
            placeholderTextColor="#8B91A7"
            value={message}
            onChangeText={setMessage}
            onSubmitEditing={sendMessage}
          />

          <TouchableOpacity style={styles.send} onPress={sendMessage}>
            <Text style={styles.sendText}>➤</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* MEMORY MODAL */}
      <Modal
        visible={memoryVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setMemoryVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Goji Memory</Text>
            <Text style={styles.modalSubtitle}>
              Saved per device ID in Supabase so Goji remembers preferences.
            </Text>
            <TextInput
              style={styles.modalInput}
              value={memoryNotes}
              onChangeText={setMemoryNotes}
              placeholder="Example: Call me Haru and keep replies short."
              placeholderTextColor="#7898A8"
              multiline
            />
            <Text style={styles.modalStatus}>{memoryStatus}</Text>
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalCancelBtn}
                onPress={() => setMemoryVisible(false)}
              >
                <Text style={styles.modalCancelText}>Close</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.modalSaveBtn}
                onPress={handleSaveMemory}
              >
                <Text style={styles.modalSaveText}>Save</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#080D18",
  },
  contentFrame: {
    flex: 1,
    width: "100%",
  },
  desktopContentFrame: {
    maxWidth: 1100,
    alignSelf: "center",
  },
  desktopHeader: {
    paddingTop: 20,
    paddingHorizontal: 24,
  },
  header: {
    paddingTop: 48,
    paddingBottom: 12,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#101827",
    borderBottomWidth: 1,
    borderBottomColor: "#20D9D2",
  },
  gojiraHeader: {
    width: 65,
    height: 65,
    resizeMode: "contain",
  },
  mikuHeader: {
    width: 65,
    height: 65,
    resizeMode: "contain",
  },
  headerCenter: {
    flex: 1,
    alignItems: "center",
  },
  title: {
    color: "#FFFFFF",
    fontSize: 25,
    fontWeight: "800",
  },
  subtitle: {
    color: "#63E8E1",
    fontSize: 11,
    marginTop: 2,
  },
  headerControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 5,
  },
  autoReadPill: {
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 12,
    backgroundColor: "#1B2638",
    borderWidth: 1,
    borderColor: "#344158",
  },
  autoReadPillActive: {
    backgroundColor: "#134E56",
    borderColor: "#63E8E1",
  },
  autoReadText: {
    color: "#FFFFFF",
    fontSize: 11,
    fontWeight: "700",
  },
  memoryPill: {
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 12,
    backgroundColor: "#172A40",
    borderWidth: 1,
    borderColor: "#63E8E1",
  },
  memoryPillText: {
    color: "#63E8E1",
    fontSize: 11,
    fontWeight: "700",
  },
  chat: {
    padding: 14,
    paddingBottom: 20,
  },
  desktopChat: {
    width: "100%",
    maxWidth: 960,
    alignSelf: "center",
    paddingHorizontal: 24,
    paddingTop: 20,
  },
  heroCard: {
    backgroundColor: "#111C2B",
    borderRadius: 22,
    overflow: "hidden",
    marginBottom: 18,
    borderWidth: 1,
    borderColor: "#20D9D2",
  },
  desktopHeroCard: {
    width: "100%",
    maxWidth: 760,
    alignSelf: "center",
  },
  heroImage: {
    width: "100%",
    height: 190,
    resizeMode: "cover",
  },
  desktopHeroImage: {
    height: 240,
  },
  heroTitle: {
    color: "#FFFFFF",
    textAlign: "center",
    fontSize: 20,
    fontWeight: "800",
    marginTop: 12,
  },
  heroSubtitle: {
    color: "#FF72AE",
    textAlign: "center",
    fontSize: 13,
    marginTop: 4,
    marginBottom: 14,
  },
  messageRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    marginVertical: 6,
  },
  aiRow: {
    alignSelf: "flex-start",
  },
  userRow: {
    alignSelf: "flex-end",
  },
  desktopMessageRow: {
    width: "100%",
    maxWidth: 760,
    alignSelf: "center",
  },
  desktopUserMessageRow: {
    justifyContent: "flex-end",
  },
  avatar: {
    width: 38,
    height: 38,
    borderRadius: 19,
    resizeMode: "cover",
    marginHorizontal: 6,
  },
  message: {
    maxWidth: "70%",
    paddingHorizontal: 15,
    paddingVertical: 12,
    borderRadius: 18,
  },
  desktopMessage: {
    maxWidth: "78%",
  },
  aiMessage: {
    backgroundColor: "#182536",
    borderBottomLeftRadius: 5,
    borderWidth: 1,
    borderColor: "#284050",
  },
  userMessage: {
    backgroundColor: "#147F8A",
    borderBottomRightRadius: 5,
    borderWidth: 1,
    borderColor: "#3BE1D9",
  },
  messageImage: {
    width: 200,
    height: 200,
    borderRadius: 12,
    marginBottom: 8,
    resizeMode: "cover",
  },
  messageText: {
    color: "#FFFFFF",
    fontSize: 16,
    lineHeight: 22,
  },
  speakButton: {
    alignSelf: "flex-start",
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 10,
    backgroundColor: "#22344A",
    borderWidth: 1,
    borderColor: "#35536B",
  },
  speakButtonText: {
    color: "#63E8E1",
    fontSize: 12,
    fontWeight: "700",
  },
  uploadedFileBar: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#111C2B",
    borderTopWidth: 1,
    borderTopColor: "#20D9D2",
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  previewThumbnail: {
    width: 44,
    height: 44,
    borderRadius: 8,
    marginRight: 10,
    borderWidth: 1,
    borderColor: "#20D9D2",
  },
  uploadedFileIcon: {
    fontSize: 25,
    marginRight: 10,
  },
  uploadedFileName: {
    color: "#FFFFFF",
    fontSize: 14,
    fontWeight: "600",
  },
  uploadedFileStatus: {
    color: "#63E8E1",
    fontSize: 12,
    marginTop: 2,
  },
  clearAttachmentText: {
    color: "#FF72AE",
    fontSize: 18,
    fontWeight: "700",
    paddingHorizontal: 8,
  },
  inputArea: {
    flexDirection: "row",
    alignItems: "center",
    padding: 10,
    backgroundColor: "#101827",
    borderTopWidth: 1,
    borderTopColor: "#263044",
  },
  desktopInputArea: {
    width: "100%",
    paddingHorizontal: 24,
  },
  attachButton: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: "#202B3D",
    justifyContent: "center",
    alignItems: "center",
    marginRight: 7,
  },
  attachText: {
    fontSize: 19,
  },
  voiceButton: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: "#202B3D",
    justifyContent: "center",
    alignItems: "center",
    marginRight: 7,
  },
  voiceText: {
    fontSize: 19,
  },
  input: {
    flex: 1,
    height: 46,
    backgroundColor: "#192334",
    color: "#FFFFFF",
    borderRadius: 23,
    paddingHorizontal: 18,
    fontSize: 16,
    borderWidth: 1,
    borderColor: "#344158",
  },
  send: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: "#FF5FA2",
    justifyContent: "center",
    alignItems: "center",
    marginLeft: 7,
  },
  sendText: {
    color: "#FFFFFF",
    fontSize: 22,
    fontWeight: "bold",
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(4, 10, 18, 0.82)",
    justifyContent: "center",
    padding: 20,
  },
  modalCard: {
    backgroundColor: "#0D2032",
    borderRadius: 14,
    padding: 18,
    borderWidth: 1,
    borderColor: "#20D9D2",
  },
  modalTitle: {
    color: "#FFFFFF",
    fontSize: 18,
    fontWeight: "800",
  },
  modalSubtitle: {
    color: "#91AEBB",
    fontSize: 12,
    marginTop: 4,
    marginBottom: 12,
  },
  modalInput: {
    minHeight: 120,
    backgroundColor: "#07111F",
    color: "#EDFAFF",
    borderRadius: 10,
    padding: 12,
    fontSize: 14,
    textAlignVertical: "top",
    borderWidth: 1,
    borderColor: "#284050",
  },
  modalStatus: {
    color: "#63E8E1",
    fontSize: 12,
    marginTop: 10,
  },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 10,
    marginTop: 14,
  },
  modalCancelBtn: {
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  modalCancelText: {
    color: "#91AEBB",
    fontWeight: "600",
  },
  modalSaveBtn: {
    backgroundColor: "#63E8E1",
    paddingVertical: 10,
    paddingHorizontal: 18,
    borderRadius: 8,
  },
  modalSaveText: {
    color: "#06131E",
    fontWeight: "800",
  },
});
