import SwiftUI

struct ReaderAppearanceSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Bindable var preferences: ReaderPreferences

    private var previewTheme: ReaderPreferences.Theme {
        preferences.theme == .system ? (colorScheme == .dark ? .dark : .light) : preferences.theme
    }

    var body: some View {
        let p = preferences.palette
        NavigationStack {
            Form {
                Picker("字体", selection: $preferences.fontFamily) {
                    ForEach(ReaderPreferences.FontFamily.allCases) { Text($0.label).tag($0) }
                }
                .listRowBackground(p.card)
                VStack(alignment: .leading) {
                    LabeledContent("字号", value: preferences.fontSize.formatted())
                    Slider(value: $preferences.fontSize, in: 15...24, step: 1) {
                        Text("字号")
                    }
                }
                .listRowBackground(p.card)
                VStack(alignment: .leading) {
                    LabeledContent("行距", value: preferences.lineHeight.formatted(.number.precision(.fractionLength(1))))
                    Slider(value: $preferences.lineHeight, in: 1.4...2, step: 0.1) {
                        Text("行距")
                    }
                }
                .listRowBackground(p.card)
                Picker("阅读纸张", selection: $preferences.theme) {
                    ForEach(ReaderPreferences.Theme.allCases) { Text($0.label).tag($0) }
                }
                .listRowBackground(p.card)
                Text("纸上得来终觉浅，绝知此事要躬行。")
                    .font(.system(size: preferences.fontSize, design: design))
                    .lineSpacing(preferences.fontSize * (preferences.lineHeight - 1))
                    .foregroundStyle(previewTheme == .dark ? Color.white : Color.black)
                    .listRowBackground(previewTheme == .dark ? Color(white: 0.09) :
                        previewTheme == .sepia ? Color(red: 0.98, green: 0.94, blue: 0.87) : Color(white: 0.98))
            }
            .scrollContentBackground(.hidden)
            .background(p.canvas)
            .navigationTitle("阅读外观")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        }
        .tint(p.accent)
        .presentationDetents([.medium, .large])
    }

    private var design: Font.Design {
        switch preferences.fontFamily {
        case .system: .default
        case .serif: .serif
        case .rounded: .rounded
        }
    }
}
