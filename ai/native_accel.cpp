#include <algorithm>
#include <cctype>
#include <cmath>
#include <map>
#include <set>
#include <sstream>
#include <string>
#include <vector>

static std::set<std::string> stop_words = {
    "the", "and", "for", "you", "that", "this", "with", "have", "what",
    "when", "where", "how", "are", "is", "it", "its", "my", "me", "to",
    "in", "on", "of", "or", "as", "be", "was", "were", "from", "about",
    "your"
};

static std::vector<std::string> tokenize(const char* raw) {
    std::vector<std::string> tokens;
    std::string current;
    for (const char* p = raw; *p; ++p) {
        unsigned char ch = static_cast<unsigned char>(*p);
        if (std::isalnum(ch) || ch == '_' || ch == '\'' || ch == '-') {
            current.push_back(static_cast<char>(std::tolower(ch)));
        } else if (!current.empty()) {
            if (!stop_words.count(current)) {
                tokens.push_back(current);
            }
            current.clear();
        }
    }
    if (!current.empty() && !stop_words.count(current)) {
        tokens.push_back(current);
    }
    return tokens;
}

extern "C" double similarity(const char* left_raw, const char* right_raw) {
    auto left = tokenize(left_raw);
    auto right = tokenize(right_raw);
    if (left.empty() || right.empty()) {
        return 0.0;
    }

    std::map<std::string, int> left_counts;
    std::map<std::string, int> right_counts;
    for (const auto& token : left) {
        left_counts[token]++;
    }
    for (const auto& token : right) {
        right_counts[token]++;
    }

    double dot = 0.0;
    double left_norm = 0.0;
    double right_norm = 0.0;
    int shared = 0;

    for (const auto& item : left_counts) {
        left_norm += item.second * item.second;
        auto found = right_counts.find(item.first);
        if (found != right_counts.end()) {
            dot += item.second * found->second;
            shared++;
        }
    }
    for (const auto& item : right_counts) {
        right_norm += item.second * item.second;
    }

    double cosine = dot / (std::sqrt(left_norm) * std::sqrt(right_norm));
    double overlap = static_cast<double>(shared) / std::max(left_counts.size(), right_counts.size());
    return (cosine * 0.7) + (overlap * 0.3);
}
