import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.Base64;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Runs patterns on java.util.regex.
 *
 * Reads the file given as argument: one job on each line, as tab separated fields
 * "flags, pattern, input, replacement", the last three in Base64 (UTF-8). A missing
 * fourth field means "list the matches". Writes one JSON array of results, in the
 * same form as engines.py. Offsets are code point offsets into the input; a position
 * between the two halves of a surrogate pair is given as a half.
 *
 * With --version it prints the Java and Unicode versions as JSON.
 */
public class JavaEngine {
    /** Lets a match be stopped: the engine reads every character through charAt. */
    static final class Timed implements CharSequence {
        final String s;
        final long deadline;
        Timed(String s, long deadline) { this.s = s; this.deadline = deadline; }
        public char charAt(int i) {
            if (System.nanoTime() > deadline) throw new IllegalStateException("time limit");
            return s.charAt(i);
        }
        public int length() { return s.length(); }
        public CharSequence subSequence(int a, int b) { return new Timed(s.substring(a, b), deadline); }
        public String toString() { return s; }
    }

    static int flags(String letters) {
        int f = 0;
        for (char c : letters.toCharArray()) {
            switch (c) {
                case 'i': f |= Pattern.CASE_INSENSITIVE; break;
                case 'm': f |= Pattern.MULTILINE; break;
                case 's': f |= Pattern.DOTALL; break;
                case 'u': f |= Pattern.UNICODE_CASE; break;
                case 'U': f |= Pattern.UNICODE_CHARACTER_CLASS; break;
                case 'd': f |= Pattern.UNIX_LINES; break;
                case 'x': f |= Pattern.COMMENTS; break;
                default: throw new IllegalArgumentException("unknown flag " + c);
            }
        }
        return f;
    }

    static String quote(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c < 0x20 || c > 0x7e) b.append(String.format("\\u%04x", (int) c));
            else b.append(c);
        }
        return b.append('"').toString();
    }

    static String at(String input, int index) {
        if (index < 0) return null;
        int cps = input.codePointCount(0, index);
        boolean inside = index > 0 && index < input.length() && Character.isHighSurrogate(input.charAt(index - 1)) && Character.isLowSurrogate(input.charAt(index));
        return inside ? (cps - 1) + ".5" : Integer.toString(cps);
    }

    static String run(String line) {
        String[] f = line.split("\t", -1);
        Base64.Decoder d = Base64.getDecoder();
        String pattern = new String(d.decode(f[1]), StandardCharsets.UTF_8);
        String input = new String(d.decode(f[2]), StandardCharsets.UTF_8);
        Pattern p;
        try {
            p = Pattern.compile(pattern, flags(f[0]));
        } catch (RuntimeException | StackOverflowError e) {
            return "{\"error\":" + quote(String.valueOf(e.getMessage()).split("\n")[0]) + "}";
        }
        try {
            Matcher m = p.matcher(new Timed(input, System.nanoTime() + 2_000_000_000L));
            if (f.length > 3) return "{\"output\":" + quote(m.replaceAll(new String(d.decode(f[3]), StandardCharsets.UTF_8))) + "}";
            StringBuilder out = new StringBuilder("{\"matches\":[");
            boolean first = true;
            while (m.find()) {
                out.append(first ? "[" : ",[");
                first = false;
                for (int g = 0; g <= m.groupCount(); g++) {
                    if (g > 0) out.append(',');
                    if (m.start(g) < 0) out.append("null");
                    else out.append('[').append(at(input, m.start(g))).append(',').append(at(input, m.end(g))).append(']');
                }
                out.append(']');
            }
            return out.append("]}").toString();
        } catch (StackOverflowError e) {
            return "{\"error\":\"stack limit\"}";
        } catch (RuntimeException e) {
            return "{\"error\":" + quote(String.valueOf(e.getMessage())) + "}";
        }
    }

    public static void main(String[] args) throws Exception {
        PrintStream out = new PrintStream(System.out, false, "UTF-8");
        if (args[0].equals("--version")) {
            // The Unicode version is not exposed before Java 9, so it is worked out from a newer character.
            String unicode = Character.isLetter(0x1E5D0) ? "16" : Character.isLetter(0x1E4D0) ? "15" : Character.isLetter(0x16A70) ? "14" : Character.isLetter(0x10E80) ? "13" : Character.isLetter(0x10FE0) ? "12" : Character.isLetter(0x1C90) ? "11" : Character.isLetter(0x1C80) ? "9" : "6";
            out.println("{\"java\":" + quote(System.getProperty("java.version")) + ",\"javaUnicode\":" + quote(unicode) + "}");
            out.flush();
            return;
        }
        List<String> lines = Files.readAllLines(Paths.get(args[0]), StandardCharsets.UTF_8);
        String[] results = new String[lines.size()];
        // A large stack, because the engine recurses once for each repeat.
        Thread t = new Thread(null, () -> {
            for (int i = 0; i < results.length; i++) results[i] = run(lines.get(i));
        }, "jobs", 512L * 1024 * 1024);
        t.start();
        t.join();
        out.print('[');
        for (int i = 0; i < results.length; i++) out.print((i > 0 ? "," : "") + results[i]);
        out.println(']');
        out.flush();
    }
}
