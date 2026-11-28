const string MissingCpu = "The test recognizer requires an explicit CPU device.";
int device = Array.IndexOf(args, "--device");
if (device < 0 || device + 1 >= args.Length || args[device + 1] != "cpu")
{
    Console.Error.WriteLine(MissingCpu);
    return 2;
}

using (FileStream audio = File.OpenRead(args[^1]))
{
    Span<byte> header = stackalloc byte[12];
    audio.ReadExactly(header);
    if (!header[..4].SequenceEqual("RIFF"u8) || !header[8..].SequenceEqual("WAVE"u8))
    {
        Console.Error.WriteLine("The test recognizer did not receive a decoded WAV chunk.");
        return 2;
    }
}

Console.WriteLine("[00:00.100 --> 00:00.400] First fixture sentence.");
Console.WriteLine("[00:00.650 --> 00:00.950] Second fixture sentence.");
Console.WriteLine("Operation finished in: 0 seconds.");

int format = Array.IndexOf(args, "--output_format");
int output = Array.IndexOf(args, "--output_dir");
if (format >= 0 && args.Skip(format + 1).TakeWhile(arg => !arg.StartsWith('-')).Any(arg => arg is "json" or "all") &&
    output >= 0 && output + 1 < args.Length)
{
    string jsonPath = Path.Combine(args[output + 1], Path.GetFileNameWithoutExtension(args[^1]) + ".json");
    File.WriteAllText(jsonPath, """
        {"language":"en","segments":[
          {"start":0.1,"end":0.4,"text":"First fixture sentence.","words":[
            {"start":0.1,"end":0.2,"word":"First"},{"start":0.2,"end":0.3,"word":"fixture"},
            {"start":0.3,"end":0.4,"word":"sentence."}]},
          {"start":0.65,"end":0.95,"text":"Second fixture sentence.","words":[
            {"start":0.65,"end":0.75,"word":"Second"},{"start":0.75,"end":0.85,"word":"fixture"},
            {"start":0.85,"end":0.95,"word":"sentence."}]}
        ]}
        """);
}
return 0;
